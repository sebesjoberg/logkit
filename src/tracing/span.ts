import { reportSpanSinkErrorToConsole } from "../sinks/console.js";
import type { Logger } from "../core/logger.js";
import { containRejection, isSpanAttributeValue } from "../core/types.js";
import type { SpanAttributeValue, SpanRecord, SpanSink } from "../core/types.js";
import { createTraceContext, formatTraceparent, parseTraceparent, randomHex } from "./traceparent.js";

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

/** Where the first failure of a span sink is reported. Without one, it is written with `console.error`. */
export type SpanSinkErrorLogger = { warn(template: string, properties?: Record<string, unknown>): void };

export function errorType(error: unknown): string {
    return error instanceof Error ? error.name : "_OTHER";
}

const reportedSinks = new WeakSet<SpanSink>();

// A span sink that fails must not fail the request or the work the span describes, so its first failure is
// reported and the later ones are not.
function reportOnce(sink: SpanSink, error: unknown, logger: SpanSinkErrorLogger | undefined): void {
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

export function emitSpan(sink: SpanSink, span: SpanRecord, logger?: SpanSinkErrorLogger): void {
    try {
        // An `async` function is assignable to `SpanSink`, so what it returns may be a promise that rejects.
        containRejection(sink(span), (error) => reportOnce(sink, error, logger));
    } catch (error) {
        reportOnce(sink, error, logger);
    }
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
        emitSpan(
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
