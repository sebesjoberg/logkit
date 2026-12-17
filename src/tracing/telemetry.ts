import { addAsyncDispose, createLogger } from "../core/logger.js";
import type { AsyncDisposal, Logger, LoggerOptions } from "../core/logger.js";
import { startSpan } from "./span.js";
import type { Span, SpanOptions } from "./span.js";
import { createTracedFetch } from "./traced-fetch.js";
import type { TracedRequest } from "./traced-fetch.js";
import type { FlushableSpanSink, SpanRecord } from "../core/types.js";

export interface TelemetryOptions extends LoggerOptions {
    /**
     * Where spans are written: the spans of `fetch`, `startSpan` and `withSpan`. Left out: no spans are written,
     * and everything else works as it does with one.
     */
    spans?: FlushableSpanSink;
    /** The `fetch` that `fetch` calls. Default: the global one. */
    fetch?: typeof fetch;
    /** Which requests of `fetch` get a `traceparent` header and a span. Default: same-origin requests, in a page. */
    propagateTo?: (url: URL) => boolean;
    /**
     * Names the span of a request, for example `"GET /api/orders/{id}"`. The name must be low cardinality: a
     * route template, never a path with ids in it. Default, and when it returns `undefined`: the HTTP method.
     */
    spanName?: (request: TracedRequest) => string | undefined;
}

export type Telemetry = AsyncDisposal & {
    /** Writes records to the sinks. */
    readonly logger: Logger;
    /**
     * `fetch` with trace context. Requests that `propagateTo` matches get a `traceparent` header and, with
     * `spans`, a client span. A request that fails (network error or status 500 and above) is logged as a
     * warning in the category `fetch` under the logger's. The response or error is passed on unchanged.
     */
    readonly fetch: typeof fetch;
    /**
     * Starts an `internal` span, which is written when `end` is called, or when a `using` block is left. The
     * span is not current anywhere: pass it as `parent`, or its `traceparent` as a request header, to put work
     * under it.
     */
    startSpan(name: string, options?: SpanOptions): Span;
    /**
     * Runs `run` in a new span and ends the span when `run` settles. When `run` throws or rejects, the span is
     * marked as failed and the error is passed on unchanged.
     */
    withSpan<T>(name: string, run: (span: Span) => T | Promise<T>): Promise<T>;
    withSpan<T>(name: string, options: SpanOptions, run: (span: Span) => T | Promise<T>): Promise<T>;
    /** Sends what the sinks and the span sink still hold. Never rejects. */
    flush(): Promise<void>;
    /**
     * Stops logging and spans at once, flushes, then disposes the sinks and the span sink. Never rejects.
     * Further calls return the same promise.
     */
    dispose(): Promise<void>;
};

async function settle(action: (() => Promise<void> | void) | undefined): Promise<void> {
    try {
        await action?.();
    } catch {
        return;
    }
}

/**
 * Creates a logger, a traced `fetch` and spans that share their sinks and their lifecycle. Each part works
 * with what it is given: without `spans` no spans are written, without `sinks` no records, and `fetch` still
 * sets the `traceparent` header.
 */
export function createTelemetry(options: TelemetryOptions = {}): Telemetry {
    const root = createLogger(options);
    const spanSink = options.spans;
    let disposal: Promise<void> | undefined;

    // Spans that end after `dispose` was called are discarded, as records are.
    const spans =
        spanSink === undefined
            ? undefined
            : (span: SpanRecord): void => {
                  if (disposal === undefined) spanSink(span);
              };

    const fetchLogger = root.child("fetch");
    const tracedFetch = createTracedFetch({
        fetch: options.fetch,
        propagateTo: options.propagateTo,
        spanName: options.spanName,
        logger: fetchLogger,
        spans,
    });

    function open(name: string, spanOptions: SpanOptions = {}): Span {
        return startSpan(name, spanOptions, spans, root);
    }

    async function withSpan<T>(
        name: string,
        second: SpanOptions | ((span: Span) => T | Promise<T>),
        third?: (span: Span) => T | Promise<T>,
    ): Promise<T> {
        const run = typeof second === "function" ? second : third;
        if (run === undefined) throw new TypeError("withSpan needs a function to run.");
        const span = open(name, typeof second === "function" ? {} : second);
        try {
            return await run(span);
        } catch (error) {
            span.fail(error);
            throw error;
        } finally {
            span.end();
        }
    }

    async function flush(): Promise<void> {
        await Promise.all([root.flush(), settle(spanSink?.flush?.bind(spanSink))]);
    }

    async function release(): Promise<void> {
        await Promise.all([
            root.dispose(),
            (async () => {
                await settle(spanSink?.flush?.bind(spanSink));
                await settle(spanSink?.dispose?.bind(spanSink));
            })(),
        ]);
    }

    function dispose(): Promise<void> {
        disposal ??= release();
        return disposal;
    }

    const telemetry = { logger: root, fetch: tracedFetch, startSpan: open, withSpan, flush, dispose };
    addAsyncDispose(telemetry, dispose);
    return telemetry;
}
