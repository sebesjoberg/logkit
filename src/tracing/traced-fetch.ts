import type { SpanAttributeValue, SpanRecord, SpanSink } from "../core/types.js";
import { emitSpan, errorType } from "./span.js";
import { createTraceContext, formatTraceparent, parseTraceparent, randomHex } from "./traceparent.js";
import type { TraceContext } from "./traceparent.js";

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

const defaultPorts: Record<string, number> = { "http:": 80, "https:": 443 };
// The methods the OpenTelemetry HTTP conventions know; any other is reported as `_OTHER`.
const knownMethods = new Set(["CONNECT", "DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT", "QUERY", "TRACE"]);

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
        emitSpan(sink, span, options.logger);
    };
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
