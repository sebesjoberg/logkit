import type { BatchOptions } from "./sinks/batching/batcher.js";
import { resolveContext, toWireRecord } from "./core/serialize.js";
import type { SerializeLimits } from "./core/serialize.js";
import { createBatchingSink } from "./sinks/batching/sink.js";
import type { BatchingSink } from "./sinks/batching/sink.js";
import { createFetchTransport, withFetchableUrl } from "./sinks/batching/transport.js";
import type { TransportOptions } from "./sinks/batching/transport.js";
import type { WireBatch, WireRecord } from "./core/types.js";

export interface HttpSinkOptions extends BatchOptions, TransportOptions {
    /** Limits applied when record properties are converted to JSON. */
    limits?: SerializeLimits;
    /** Page-level fields sent once per batch (release, page URL). Evaluated when the batch is built. */
    context?: () => Record<string, unknown>;
}

/**
 * A sink that posts batches of records as JSON (`WireBatch`) to your own backend.
 * Batches are flushed by size, by interval and when the page is hidden.
 */
export function getHttpSink(options: HttpSinkOptions): BatchingSink {
    const sink = createBatchingSink<WireRecord>({
        ...options,
        ...createFetchTransport({ ...options, beaconAsJson: false }),
        map: (record) => toWireRecord(record, options.limits),
        serialize: (records, dropped) => {
            const batch: WireBatch = { context: resolveContext(options.context), dropped, records: [...records] };
            return JSON.stringify(batch);
        },
    });
    return withFetchableUrl(sink, options);
}
