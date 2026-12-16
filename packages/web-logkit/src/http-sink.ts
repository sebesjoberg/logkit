import { resolveContext } from "./serialize.js";
import { createBatchingSink } from "./sink.js";
import type { BatchingSink, BatchingSinkOptions } from "./sink.js";
import type { WireBatch } from "./types.js";

export interface HttpSinkOptions extends BatchingSinkOptions {
    /** Page-level fields sent once per batch (release, page URL). Evaluated when the batch is built. */
    context?: () => Record<string, unknown>;
}

/**
 * A LogTape sink that posts batches of records as JSON (`WireBatch`) to your own backend.
 * Batches are flushed by size, by interval and when the page is hidden.
 */
export function getHttpSink(options: HttpSinkOptions): BatchingSink {
    return createBatchingSink({
        ...options,
        beaconAsJson: false,
        serialize: (records, dropped) => {
            const batch: WireBatch = { context: resolveContext(options.context), dropped, records: [...records] };
            return JSON.stringify(batch);
        },
    });
}
