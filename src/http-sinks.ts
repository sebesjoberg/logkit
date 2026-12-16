import type { HttpSinkOptions } from "./http-sink.js";
import { resolveContext, toWireRecord, toWireSpan } from "./serialize.js";
import { createBatchingSink } from "./sink.js";
import type { BatchingSink } from "./sink.js";
import { createFetchTransport, withFetchableUrl } from "./transport.js";
import type { LogRecord, SpanRecord, WireRecord } from "./types.js";

/** A log sink and a span sink that share one batch: one queue, one timer and one request for both kinds. */
export interface CombinedSinks {
    /** For the `sinks` of `createLogger`. */
    logs: BatchingSink;
    /** For the `spans` of `createTracedFetch` and `withSpan`. */
    spans: BatchingSink<SpanRecord>;
    /** Sends the shared batch, records and spans, and resolves when it is delivered or discarded. Never rejects. */
    flush(): Promise<void>;
    /**
     * Disposes both sinks: what is still queued is sent once, without retries, the way `BatchingSink.dispose`
     * sends it. To wait for delivery, `await flush()` first.
     */
    dispose(): void;
}

type Item = { record: WireRecord } | { span: SpanRecord };
type Input = { record: LogRecord } | { span: SpanRecord };

/**
 * A log sink and a span sink that post to one URL in one batch, `{ context, dropped, records, spans }`, with an
 * empty array left out. `createRelayHandler` reads such a body. `maxBatchSize` and `maxQueueSize` count records
 * and spans together, and `dropped` counts both. Flushing either sink flushes the shared batch. Disposing one
 * sink stops what is written to it; the batch is sent and released once both are disposed, or by `dispose`.
 */
export function getHttpSinks(options: HttpSinkOptions): CombinedSinks {
    const shared = createBatchingSink<Item, Input>({
        ...options,
        ...createFetchTransport({ ...options, beaconAsJson: false }),
        map: (input) =>
            "record" in input
                ? { record: toWireRecord(input.record, options.limits) }
                : { span: toWireSpan(input.span) },
        serialize: (items, dropped) => {
            const records: WireRecord[] = [];
            const spans: SpanRecord[] = [];
            for (const item of items) {
                if ("record" in item) records.push(item.record);
                else spans.push(item.span);
            }
            // JSON leaves out a field whose value is undefined.
            return JSON.stringify({
                context: resolveContext(options.context),
                dropped,
                records: records.length > 0 ? records : undefined,
                spans: spans.length > 0 ? spans : undefined,
            });
        },
    });
    // The batch is disposed with the second sink, so disposing the logger does not discard the spans still to come.
    let open = 2;

    function side<R>(wrap: (value: R) => Input): BatchingSink<R> {
        let disposed = false;
        function write(value: R): void {
            if (!disposed) shared(wrap(value));
        }
        function dispose(): void {
            if (disposed) return;
            disposed = true;
            if (--open === 0) shared.dispose();
        }
        return withFetchableUrl(Object.assign(write, { flush: shared.flush, dispose }), options);
    }

    const logs = side((record: LogRecord) => ({ record }));
    const spans = side((span: SpanRecord) => ({ span }));
    return {
        logs,
        spans,
        flush: shared.flush,
        dispose: () => {
            logs.dispose();
            spans.dispose();
        },
    };
}
