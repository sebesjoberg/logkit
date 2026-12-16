import type { BatchOptions } from "./batcher.js";
import { resolveContext, toWireSpan } from "./serialize.js";
import { createBatchingSink } from "./sink.js";
import type { BatchingSink } from "./sink.js";
import { createFetchTransport, withFetchableUrl } from "./transport.js";
import type { TransportOptions } from "./transport.js";
import type { SpanRecord, WireSpanBatch } from "./types.js";

export interface HttpSpanSinkOptions extends BatchOptions, TransportOptions {
    /** Page-level fields sent once per batch (release, page URL). Evaluated when the batch is built. */
    context?: () => Record<string, unknown>;
}

/**
 * A span sink that posts batches of spans as JSON (`WireSpanBatch`) to your own backend.
 * Batches are flushed by size, by interval and when the page is hidden.
 */
export function getHttpSpanSink(options: HttpSpanSinkOptions): BatchingSink<SpanRecord> {
    const sink = createBatchingSink<SpanRecord, SpanRecord>({
        ...options,
        ...createFetchTransport({ ...options, beaconAsJson: false }),
        map: toWireSpan,
        serialize: (spans, dropped) => {
            const batch: WireSpanBatch = { context: resolveContext(options.context), dropped, spans: [...spans] };
            return JSON.stringify(batch);
        },
    });
    return withFetchableUrl(sink, options);
}
