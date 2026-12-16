import { AsyncLocalStorage } from "node:async_hooks";
import { parseTraceparent } from "./trace.js";

export interface LogContext {
    /** Runs `fn` with these properties on every record logged inside it, on top of those of an outer `run`. */
    run<T>(properties: Record<string, unknown>, fn: () => T): T;
    /** The properties of the `run` the caller is inside, or `undefined` outside one. Pass it as `context`. */
    get(): Record<string, unknown> | undefined;
}

/**
 * Creates a store for properties that follow an asynchronous call chain, such as the trace id of the request
 * being handled. Pass its `get` as the `context` option of `createLogger`.
 */
export function createLogContext(): LogContext {
    const storage = new AsyncLocalStorage<Record<string, unknown>>();
    return {
        run: (properties, fn) => storage.run({ ...storage.getStore(), ...properties }, fn),
        get: () => storage.getStore(),
    };
}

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
