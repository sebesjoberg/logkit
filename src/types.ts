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
