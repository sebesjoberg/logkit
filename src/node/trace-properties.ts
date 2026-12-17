import { parseTraceparent } from "../tracing/traceparent.js";

// A type alias, not an interface, so that it is assignable to the `Record<string, unknown>` that `run` takes.
export type TraceProperties = {
    /** 32 lowercase hex characters. */
    traceId?: string;
    /** 16 lowercase hex characters. */
    spanId?: string;
};

/**
 * Reads the trace id and span id from an incoming `traceparent` header, as properties the sinks send as the
 * record's trace context. A missing or invalid header gives no properties.
 */
export function traceProperties(traceparent: string | readonly string[] | null | undefined): TraceProperties {
    const value = typeof traceparent === "string" ? traceparent : traceparent?.[0];
    const context = value === undefined ? undefined : parseTraceparent(value);
    return context === undefined ? {} : { traceId: context.traceId, spanId: context.spanId };
}
