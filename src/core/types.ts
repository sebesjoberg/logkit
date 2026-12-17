export const logLevels = ["debug", "info", "warn", "error"] as const;

export type LogLevel = (typeof logLevels)[number];

export interface LogRecord {
    /** Milliseconds since the Unix epoch. */
    readonly timestamp: number;
    readonly level: LogLevel;
    readonly category: readonly string[];
    /** The message as written at the call site, with its `{Name}` placeholders. */
    readonly template: string;
    /** The template with its placeholders replaced by property values. */
    readonly message: string;
    readonly properties: Record<string, unknown>;
}

/** A sink is a function that writes a record somewhere. It may throw; the logger contains and reports it. */
export type Sink = (record: LogRecord) => void;

/**
 * Decides what a record looks like as text, where a sink decides where it goes. A sink that writes text, such as
 * the console sink, takes one as its `formatter`, so one formatter works in every text sink. It returns the text of
 * one record without a line break at its end; the sink adds that. A formatter for machines keeps that text to one
 * line, as `jsonLines()` does; `pretty()` is for people and may span several lines, for a large properties object
 * or an error's stack.
 */
export type TextFormatter = (record: LogRecord) => string;

/** A sink with an optional lifecycle: the root logger's `flush()` and `dispose()` call these when present. */
export type FlushableSink = Sink & {
    /** Delivers what the sink still holds. */
    flush?(): Promise<void>;
    /**
     * Releases timers and listeners. Synchronous: the root logger awaits `flush` before it, so a sink that is
     * disposed directly decides itself what happens to the records it still holds.
     */
    dispose?(): void;
};

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export type JsonObject = Record<string, JsonValue>;

/** One log record as it travels from the browser to the backend endpoint. */
export interface WireRecord {
    /** Milliseconds since the Unix epoch, from the browser's clock. */
    timestamp: number;
    level: LogLevel;
    category: string[];
    /** The message template with its placeholders, constant per call site. */
    template: string;
    /** The rendered message. */
    message: string;
    properties: JsonObject;
    /** 32 lowercase hex characters. */
    traceId?: string;
    /** 16 lowercase hex characters. */
    spanId?: string;
}

/** The JSON body the HTTP sink posts. */
export interface WireBatch {
    /** Page-level fields, evaluated once per batch. */
    context: JsonObject;
    /** Records the browser discarded since the previous batch (queue overflow, oversized or undeliverable). */
    dropped: number;
    records: WireRecord[];
}

const traceIdPattern = /^[0-9a-f]{32}$/;
const spanIdPattern = /^[0-9a-f]{16}$/;

export function isTraceId(value: unknown): value is string {
    return typeof value === "string" && traceIdPattern.test(value) && value !== "0".repeat(32);
}

export function isSpanId(value: unknown): value is string {
    return typeof value === "string" && spanIdPattern.test(value) && value !== "0".repeat(16);
}

export function isLogLevel(value: unknown): value is LogLevel {
    return logLevels.some((level) => level === value);
}

export type SpanKind = "client" | "internal";

export type SpanStatus = "unset" | "ok" | "error";

export type SpanAttributeValue = string | number | boolean;

/** One finished span: a timed operation that belongs to a trace. */
export interface SpanRecord {
    /** 32 lowercase hex characters. */
    readonly traceId: string;
    /** 16 lowercase hex characters. */
    readonly spanId: string;
    /** The span this one is a child of. Left out on the first span of a trace. */
    readonly parentSpanId?: string;
    /** Low cardinality: `"GET"` or `"GET /api/orders/{id}"`, never a URL with ids in it. */
    readonly name: string;
    /** `"client"` for an outgoing request, `"internal"` for work inside the application. */
    readonly kind: SpanKind;
    /** Milliseconds since the Unix epoch. May have a fraction. */
    readonly startTime: number;
    /** Milliseconds since the Unix epoch. May have a fraction. */
    readonly endTime: number;
    readonly status: SpanStatus;
    readonly attributes: Readonly<Record<string, SpanAttributeValue>>;
}

/** A span sink is a function that writes a finished span somewhere. Its callers contain what it throws and report it once. */
export type SpanSink = (span: SpanRecord) => void;

/** A span sink with an optional lifecycle. Nothing calls these for you: call them when the application stops. */
export type FlushableSpanSink = SpanSink & {
    /** Delivers what the sink still holds. */
    flush?(): Promise<void>;
    /** Releases timers and listeners. Call `flush` before it. */
    dispose?(): void;
};

/** The JSON body the HTTP span sink posts. */
export interface WireSpanBatch {
    /** Page-level fields, evaluated once per batch. */
    context: JsonObject;
    /** Spans the browser discarded since the previous batch (queue overflow, oversized or undeliverable). */
    dropped: number;
    spans: SpanRecord[];
}

/** Hands the rejection of a promise that a sink returned to `onError`, so it is not left unhandled. */
export function containRejection(result: unknown, onError: (error: unknown) => void): void {
    if (result instanceof Promise) result.catch(onError);
}

export function isSpanAttributeValue(value: unknown): value is SpanAttributeValue {
    return (
        typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))
    );
}
