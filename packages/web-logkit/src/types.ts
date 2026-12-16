export const logLevels = ["trace", "debug", "info", "warning", "error", "fatal"] as const;

export type WireLogLevel = (typeof logLevels)[number];

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export type JsonObject = Record<string, JsonValue>;

/** One log record as it travels from the browser to the backend endpoint. */
export interface WireRecord {
    /** Milliseconds since the Unix epoch, from the browser's clock. */
    timestamp: number;
    level: WireLogLevel;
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

export function isWireLogLevel(value: unknown): value is WireLogLevel {
    return logLevels.some((level) => level === value);
}
