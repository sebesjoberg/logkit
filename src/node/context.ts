import { AsyncLocalStorage } from "node:async_hooks";

export interface LogContext {
    /** Runs `fn` with these properties on every record logged inside it, on top of those of an outer `run`. */
    run<T>(properties: Record<string, unknown>, fn: () => T): T;
    /** The properties of the `run` the caller is inside, or `undefined` outside one. Pass it as `context`. */
    get(): Record<string, unknown> | undefined;
}

/**
 * Creates a store for properties that follow an asynchronous call chain, such as the trace id of the request
 * being handled. Pass its `get` as the `context` option of `createTelemetry` or `createLogger`.
 */
export function createLogContext(): LogContext {
    const storage = new AsyncLocalStorage<Record<string, unknown>>();
    return {
        run: (properties, fn) => storage.run({ ...storage.getStore(), ...properties }, fn),
        get: () => storage.getStore(),
    };
}
