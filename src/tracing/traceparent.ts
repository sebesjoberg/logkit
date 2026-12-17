export interface TraceContext {
    /** 32 lowercase hex characters. */
    traceId: string;
    /** 16 lowercase hex characters. */
    spanId: string;
    sampled: boolean;
}

const traceparentPattern = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;

export function randomHex(bytes: number): string {
    const buffer = new Uint8Array(bytes);
    do {
        crypto.getRandomValues(buffer);
    } while (buffer.every((byte) => byte === 0));
    let hex = "";
    for (const byte of buffer) hex += byte.toString(16).padStart(2, "0");
    return hex;
}

export function formatTraceparent(context: TraceContext): string {
    return `00-${context.traceId}-${context.spanId}-${context.sampled ? "01" : "00"}`;
}

export function createTraceContext(): TraceContext {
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
