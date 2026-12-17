import { reportSpanSinkErrorToConsole } from "../sinks/console.js";
import type { Logger } from "../core/logger.js";
import { containRejection, isSpanAttributeValue } from "../core/types.js";
import type { SpanAttributeValue, SpanRecord, SpanSink } from "../core/types.js";

export interface TraceContext {
    /** 32 lowercase hex characters. */
    traceId: string;
    /** 16 lowercase hex characters. */
    spanId: string;
    sampled: boolean;
}

export interface TracedFetchOptions {
    /** Replaces the global `fetch`. */
    fetch?: typeof fetch;
    /** Which requests get a `traceparent` header. Default: same-origin requests only. */
    propagateTo?: (url: URL) => boolean;
    /** Where failed requests are logged. Left out: failures are not logged. */
    logger?: { warn(template: string, properties?: Record<string, unknown>): void };
    /**
     * Where a client span is written for every request that gets a `traceparent` header. The span has the span
     * id the header carries, so the server's span becomes its child. Left out: no spans.
     */
    spans?: SpanSink;
    /**
     * Names the span of a request, for example `"GET /api/orders/{id}"`. The name must be low cardinality: a
     * route template, never a path with ids in it. Default, and when it returns `undefined`: the HTTP method.
     */
    spanName?: (request: TracedRequest) => string | undefined;
}

/** What `spanName` is called with. */
export interface TracedRequest {
    /** In upper case. */
    method: string;
    url: URL;
}

/** What `startSpan` and `withSpan` of `createTelemetry` take besides the name. */
export interface SpanOptions {
    /**
     * The span this one is a child of: a `Span`, or a `traceparent` value. Left out or not valid: a new trace.
     */
    parent?: Span | string;
    /** Set when the span starts. Strings, numbers and booleans. */
    attributes?: Record<string, SpanAttributeValue>;
}

export type DisposeKey = SymbolConstructor extends { readonly dispose: infer Key extends symbol } ? Key : never;

/** `using` support, present where the compiler's `lib` knows `Symbol.dispose`. */
export type Disposal = { [Key in DisposeKey]: () => void };

/**
 * A span that is running. It is written to the span sink when it ends, once. With `using`, it ends when the
 * block is left.
 */
export type Span = Disposal & {
    /** 32 lowercase hex characters. */
    readonly traceId: string;
    /** 16 lowercase hex characters. */
    readonly spanId: string;
    /** The span as a W3C `traceparent` value: the `traceparent` header of a request that belongs under it. */
    readonly traceparent: string;
    /** A logger whose records carry this span's trace id and span id, so a trace backend shows them on it. */
    readonly logger: Logger;
    /** Sets an attribute. A value that is not a string, a finite number or a boolean is ignored. */
    set(key: string, value: SpanAttributeValue): void;
    /** Marks the span as failed: the status `error` and `error.type`, the error's `name`. */
    fail(error?: unknown): void;
    /** Ends the span and writes it. Later calls, and `set` and `fail` after it, do nothing. */
    end(): void;
};

const defaultPorts: Record<string, number> = { "http:": 80, "https:": 443 };
// The methods the OpenTelemetry HTTP conventions know; any other is reported as `_OTHER`.
const knownMethods = new Set(["CONNECT", "DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT", "QUERY", "TRACE"]);

const traceparentPattern = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;

function randomHex(bytes: number): string {
    const buffer = new Uint8Array(bytes);
    do {
        crypto.getRandomValues(buffer);
    } while (buffer.every((byte) => byte === 0));
    let hex = "";
    for (const byte of buffer) hex += byte.toString(16).padStart(2, "0");
    return hex;
}

function formatTraceparent(context: TraceContext): string {
    return `00-${context.traceId}-${context.spanId}-${context.sampled ? "01" : "00"}`;
}

function createTraceContext(): TraceContext {
    return { traceId: randomHex(16), spanId: randomHex(8), sampled: true };
}

/** Creates a W3C `traceparent` header value (version 00, sampled) with a new random trace id and span id. */
export function createTraceparent(): string {
    return formatTraceparent(createTraceContext());
}

/** Parses a W3C `traceparent` header value. Returns `undefined` when it is not valid. */
export function parseTraceparent(value: string): TraceContext | undefined {
    const match = traceparentPattern.exec(value.trim());
    if (match === null) return undefined;
    const [, version, traceId, spanId, flags, extra] = match;
    if (version === undefined || traceId === undefined || spanId === undefined || flags === undefined) return undefined;
    if (version === "ff" || (version === "00" && extra !== undefined)) return undefined;
    if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return undefined;
    return { traceId, spanId, sampled: (Number.parseInt(flags, 16) & 1) === 1 };
}

function baseUrl(): string | undefined {
    return typeof location === "undefined" ? undefined : location.href;
}

function resolveUrl(input: RequestInfo | URL): URL | undefined {
    try {
        if (input instanceof URL) return input;
        return new URL(typeof input === "string" ? input : input.url, baseUrl());
    } catch {
        return undefined;
    }
}

function isSameOrigin(url: URL): boolean {
    return typeof location !== "undefined" && url.origin === location.origin;
}

// The query string is left out of logs: it routinely carries tokens and personal data.
function describePath(url: URL | undefined): string {
    if (url === undefined) return "";
    return isSameOrigin(url) ? url.pathname : `${url.origin}${url.pathname}`;
}

function resolveMethod(input: RequestInfo | URL, init: RequestInit | undefined): string {
    if (init?.method !== undefined) return init.method;
    if (typeof input === "object" && "method" in input) return input.method;
    return "GET";
}

function wasAborted(input: RequestInfo | URL, init: RequestInit | undefined): boolean {
    if (init?.signal?.aborted === true) return true;
    return typeof input === "object" && "signal" in input && input.signal.aborted;
}

function errorType(error: unknown): string {
    return error instanceof Error ? error.name : "_OTHER";
}

const reportedSinks = new WeakSet<SpanSink>();

// A span sink that fails must not fail the request or the work the span describes, so its first failure is
// reported and the later ones are not.
function reportOnce(sink: SpanSink, error: unknown, logger: TracedFetchOptions["logger"]): void {
    if (reportedSinks.has(sink)) return;
    reportedSinks.add(sink);
    try {
        if (logger === undefined) reportSpanSinkErrorToConsole(error);
        else {
            logger.warn("A span sink failed, and its later failures are not reported: {reason}", {
                reason: error instanceof Error ? error.message : String(error),
                error,
            });
        }
    } catch {
        // Reporting a failure must not become a failure of the caller.
    }
}

function emit(sink: SpanSink, span: SpanRecord, logger?: TracedFetchOptions["logger"]): void {
    try {
        // An `async` function is assignable to `SpanSink`, so what it returns may be a promise that rejects.
        containRejection(sink(span), (error) => reportOnce(sink, error, logger));
    } catch (error) {
        reportOnce(sink, error, logger);
    }
}

/** `status` is left out when no status was read: a failed request, or an opaque response, whose status is 0. */
type EndSpan = (durationMs: number, status?: number, failure?: string) => void;

function startClientSpan(
    options: TracedFetchOptions,
    sink: SpanSink,
    context: TraceContext,
    parentSpanId: string | undefined,
    originalMethod: string,
    url: URL,
): EndSpan {
    const startTime = Date.now();
    return (durationMs, status, failure) => {
        const upperMethod = originalMethod.toUpperCase();
        const method = knownMethods.has(upperMethod) ? upperMethod : "_OTHER";
        const attributes: Record<string, SpanAttributeValue> = {
            "http.request.method": method,
            "server.address": url.hostname,
            // Without credentials, query string and fragment, as `path` in the warning: they carry secrets.
            "url.full": `${url.protocol}//${url.host}${url.pathname}`,
        };
        if (originalMethod !== method) attributes["http.request.method_original"] = originalMethod;
        const port = url.port !== "" ? Number(url.port) : defaultPorts[url.protocol];
        if (port !== undefined) attributes["server.port"] = port;
        if (status !== undefined && status !== 0) attributes["http.response.status_code"] = status;
        if (failure !== undefined) attributes["error.type"] = failure;
        let name: string | undefined;
        try {
            name = options.spanName?.({ method: upperMethod, url });
        } catch {
            name = undefined;
        }
        const span: SpanRecord = {
            traceId: context.traceId,
            spanId: context.spanId,
            ...(parentSpanId === undefined ? {} : { parentSpanId }),
            name: name !== undefined && name.trim() !== "" ? name : method === "_OTHER" ? "HTTP" : method,
            kind: "client",
            startTime,
            endTime: startTime + durationMs,
            status: failure === undefined ? "unset" : "error",
            attributes,
        };
        emit(sink, span, options.logger);
    };
}

// Older runtimes have no Symbol.dispose, so it is looked up instead of assumed.
function addDispose<T extends object>(target: T, dispose: () => void): asserts target is T & Disposal {
    const key: unknown = Reflect.get(Symbol, "dispose");
    if (typeof key === "symbol") Object.defineProperty(target, key, { value: dispose });
}

/**
 * Starts an `internal` span. Without a sink, or under a parent that is not sampled, it is never written, but it
 * still has ids and a `traceparent`, so requests and records under it share its trace.
 */
export function startSpan(name: string, options: SpanOptions, sink: SpanSink | undefined, logger: Logger): Span {
    const parentValue = typeof options.parent === "string" ? options.parent : options.parent?.traceparent;
    const parent = parseTraceparent(parentValue ?? "");
    const context = parent === undefined ? createTraceContext() : { ...parent, spanId: randomHex(8) };
    const attributes: Record<string, SpanAttributeValue> = {};
    for (const [key, value] of Object.entries(options.attributes ?? {})) {
        if (isSpanAttributeValue(value)) attributes[key] = value;
    }
    const startTime = Date.now();
    const startedAt = performance.now();
    let failure: string | undefined;
    let ended = false;

    function end(): void {
        if (ended) return;
        ended = true;
        if (sink === undefined || !context.sampled) return;
        emit(
            sink,
            {
                traceId: context.traceId,
                spanId: context.spanId,
                ...(parent === undefined ? {} : { parentSpanId: parent.spanId }),
                name,
                kind: "internal",
                startTime,
                endTime: startTime + performance.now() - startedAt,
                status: failure === undefined ? "unset" : "error",
                attributes: failure === undefined ? attributes : { ...attributes, "error.type": failure },
            },
            logger,
        );
    }

    const span = {
        traceId: context.traceId,
        spanId: context.spanId,
        traceparent: formatTraceparent(context),
        logger: logger.with({ traceId: context.traceId, spanId: context.spanId }),
        set(key: string, value: SpanAttributeValue): void {
            if (!ended && isSpanAttributeValue(value)) attributes[key] = value;
        },
        fail(error?: unknown): void {
            if (!ended) failure = errorType(error);
        },
        end,
    };
    addDispose(span, end);
    return span;
}

/**
 * Wraps `fetch`: adds a `traceparent` header to matching requests and logs a warning with the same trace id
 * when a request fails (network error or status 500 and above). With `spans`, it also writes a client span for
 * every request that got the header. The response or error is passed on unchanged.
 */
export function createTracedFetch(options: TracedFetchOptions = {}): typeof fetch {
    const propagateTo = options.propagateTo ?? isSameOrigin;

    return async (input, init) => {
        const fetchFn = options.fetch ?? globalThis.fetch;
        const url = resolveUrl(input);
        const originalMethod = resolveMethod(input, init);
        const method = originalMethod.toUpperCase();
        const path = describePath(url);
        const trace: { traceId?: string; spanId?: string } = {};
        let request = init;
        let endSpan: EndSpan | undefined;

        if (url !== undefined && propagateTo(url)) {
            const inherited = typeof input === "object" && "headers" in input ? input.headers : undefined;
            const headers = new Headers(init?.headers ?? inherited);
            const inbound = parseTraceparent(headers.get("traceparent") ?? "");
            let context = inbound ?? createTraceContext();
            if (options.spans !== undefined) {
                if (context.sampled) {
                    // The caller's traceparent names the caller's span, so the request gets a span id of its own under it.
                    if (inbound !== undefined) context = { ...inbound, spanId: randomHex(8) };
                    endSpan = startClientSpan(options, options.spans, context, inbound?.spanId, originalMethod, url);
                }
            }
            headers.set("traceparent", formatTraceparent(context));
            trace.traceId = context.traceId;
            trace.spanId = context.spanId;
            request = { ...init, headers };
        }

        const startedAt = performance.now();
        const elapsed = (): number => Math.round(performance.now() - startedAt);
        let response: Response;
        try {
            response = await fetchFn(input, request);
        } catch (error) {
            const aborted = wasAborted(input, init);
            endSpan?.(performance.now() - startedAt, undefined, aborted ? undefined : errorType(error));
            if (!aborted) {
                options.logger?.warn("Request {method} {path} failed: {reason}", {
                    ...trace,
                    method,
                    path,
                    reason: error instanceof Error ? error.message : String(error),
                    durationMs: elapsed(),
                    error,
                });
            }
            throw error;
        }
        const { status } = response;
        endSpan?.(performance.now() - startedAt, status, status >= 400 ? String(status) : undefined);
        if (status >= 500) {
            options.logger?.warn("Request {method} {path} returned {status}", {
                ...trace,
                method,
                path,
                status,
                durationMs: elapsed(),
            });
        }
        return response;
    };
}
