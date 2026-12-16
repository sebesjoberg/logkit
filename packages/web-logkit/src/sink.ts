import type { Drainable, LogRecord, Sink } from "@logtape/logtape";
import { createBatcher } from "./batcher.js";
import type { BatchOptions } from "./batcher.js";
import { toWireRecord } from "./serialize.js";
import type { SerializeLimits } from "./serialize.js";
import { createFetchTransport } from "./transport.js";
import type { TransportOptions } from "./transport.js";
import type { WireRecord } from "./types.js";

export interface BatchingSinkOptions extends BatchOptions, TransportOptions {
    /** Limits applied when record properties are converted to JSON. */
    limits?: SerializeLimits;
}

/** A LogTape sink that batches records and delivers them over HTTP. */
export type BatchingSink = Sink &
    Drainable & {
        /** Sends everything queued and resolves once it is delivered or discarded. Never rejects. */
        flush(): Promise<void>;
        /** Stops timers and page listeners and discards what is still queued. */
        dispose(): void;
    };

export interface BatchingSinkConfig extends BatchingSinkOptions {
    serialize: (records: readonly WireRecord[], dropped: number) => string;
    beaconAsJson: boolean;
}

// Older Safari has no Symbol.asyncDispose; LogTape looks the symbol up the same way.
const asyncDisposeSymbol: symbol = Symbol.asyncDispose ?? Symbol.for("Symbol.asyncDispose");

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

export function createBatchingSink(config: BatchingSinkConfig): BatchingSink {
    const batcher = createBatcher<WireRecord>({
        ...config,
        transport: createFetchTransport(config),
    });
    const stopListening = onPageHide(batcher.flushOnPageHide);

    function write(record: LogRecord): void {
        try {
            batcher.add(toWireRecord(record, config.limits));
        } catch {
            // A record that cannot be converted is skipped: logging must never break the caller.
        }
    }

    function dispose(): void {
        stopListening();
        batcher.dispose();
    }

    const sink: BatchingSink = Object.assign(write, {
        flush: batcher.flush,
        drain: batcher.flush,
        dispose,
    });
    Object.defineProperty(sink, asyncDisposeSymbol, {
        value: async (): Promise<void> => {
            await batcher.flush();
            dispose();
        },
    });
    return sink;
}
