import { getLogger } from "@logtape/logtape";
import type { Logger } from "@logtape/logtape";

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
    /** Where failed requests are logged. Default `getLogger(["fetch"])`. */
    logger?: Logger;
}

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
    if (init?.method !== undefined) return init.method.toUpperCase();
    if (typeof input === "object" && "method" in input) return input.method.toUpperCase();
    return "GET";
}

function wasAborted(input: RequestInfo | URL, init: RequestInit | undefined): boolean {
    if (init?.signal?.aborted === true) return true;
    return typeof input === "object" && "signal" in input && input.signal.aborted;
}

/**
 * Wraps `fetch`: adds a `traceparent` header to matching requests and logs a warning with the same trace id
 * when a request fails (network error or status 500 and above). The response or error is passed on unchanged.
 */
export function createTracedFetch(options: TracedFetchOptions = {}): typeof fetch {
    const propagateTo = options.propagateTo ?? isSameOrigin;

    return async (input, init) => {
        const fetchFn = options.fetch ?? globalThis.fetch;
        const logger = options.logger ?? getLogger(["fetch"]);
        const url = resolveUrl(input);
        const method = resolveMethod(input, init);
        const path = describePath(url);
        const trace: { traceId?: string; spanId?: string } = {};
        let request = init;

        if (url !== undefined && propagateTo(url)) {
            const inherited = typeof input === "object" && "headers" in input ? input.headers : undefined;
            const headers = new Headers(init?.headers ?? inherited);
            const context = parseTraceparent(headers.get("traceparent") ?? "") ?? createTraceContext();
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
            if (!wasAborted(input, init)) {
                logger.warn("Request {method} {path} failed: {reason}", {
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
        if (response.status >= 500) {
            logger.warn("Request {method} {path} returned {status}", {
                ...trace,
                method,
                path,
                status: response.status,
                durationMs: elapsed(),
            });
        }
        return response;
    };
}

let defaultTracedFetch: typeof fetch | undefined;

/** `createTracedFetch()` with the default options. */
export const tracedFetch: typeof fetch = (input, init) => {
    defaultTracedFetch ??= createTracedFetch();
    return defaultTracedFetch(input, init);
};
