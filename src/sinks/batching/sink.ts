import { createBatcher } from "./batcher.js";
import type { BatchOptions, SendOutcome } from "./batcher.js";
import type { LogRecord } from "../../core/types.js";

export interface BatchingSinkConfig<T, R = LogRecord> extends BatchOptions {
    /** Converts a record to the item that is queued. A record it throws on is skipped. */
    map: (record: R) => T;
    /** Builds one request body. `dropped` counts the records discarded since the previous body. */
    serialize: (items: readonly T[], dropped: number) => string;
    /**
     * Delivers one body and answers `"ok"`, `"retry"` (try again after a delay) or `"drop"` (give up).
     * A rejection counts as `"retry"`.
     */
    send: (body: string) => Promise<SendOutcome>;
    /** Fire-and-forget delivery for when the page is hidden or unloaded. Default: `send`. */
    sendOnPageHide?: (body: string) => void;
}

/** A sink that batches records: log records, or spans as `BatchingSink<SpanRecord>`. */
export type BatchingSink<R = LogRecord> = ((record: R) => void) & {
    /** Sends everything queued and resolves once it is delivered or discarded. Never rejects. */
    flush(): Promise<void>;
    /**
     * Stops timers and page listeners. What is still queued, a batch waiting to be retried included, is sent
     * once without waiting for the answer, the way it is when a page is hidden: nothing is retried and a failed
     * request loses its records. To wait for delivery, with retries, `await flush()` first; the root logger's
     * `dispose()` does. Records written after the call are discarded.
     */
    dispose(): void;
};

function onPageHide(listener: () => void): () => void {
    if (typeof window === "undefined" || typeof document === "undefined") return () => {};
    const onVisibilityChange = (): void => {
        if (document.visibilityState === "hidden") listener();
    };
    window.addEventListener("pagehide", listener);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
        window.removeEventListener("pagehide", listener);
        document.removeEventListener("visibilitychange", onVisibilityChange);
    };
}

/**
 * Builds a sink that queues records and delivers them in batches: by size, by interval and when the page is
 * hidden, with a capped queue and retries. The built-in network sinks are made with it. `R` is what the sink
 * takes: a log record by default, or a `SpanRecord` for a span sink.
 */
export function createBatchingSink<T, R = LogRecord>(config: BatchingSinkConfig<T, R>): BatchingSink<R> {
    function sendOnPageHide(body: string): void {
        // Runs inside a page event listener, where a throw or a rejection would surface as an uncaught error.
        try {
            if (config.sendOnPageHide !== undefined) config.sendOnPageHide(body);
            else config.send(body).catch(() => {});
        } catch {
            return;
        }
    }

    const batcher = createBatcher<T>({ ...config, transport: { send: config.send, sendOnPageHide } });
    const stopListening = onPageHide(batcher.flushOnPageHide);

    function write(record: R): void {
        try {
            batcher.add(config.map(record));
        } catch {
            // A record that cannot be converted is skipped: logging must never break the caller.
        }
    }

    function dispose(): void {
        stopListening();
        // Synchronous, as `FlushableSink.dispose` is, so the queue leaves the way it does when a page is hidden.
        batcher.flushOnPageHide();
        batcher.dispose();
    }

    return Object.assign(write, { flush: batcher.flush, dispose });
}
