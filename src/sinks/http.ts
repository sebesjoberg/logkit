import type { BatchOptions } from "./batching/batcher.js";
import { resolveContext, toWireRecord, toWireSpan } from "../core/serialize.js";
import type { SerializeLimits } from "../core/serialize.js";
import { createBatchingSink } from "./batching/sink.js";
import type { BatchingSink } from "./batching/sink.js";
import { createFetchTransport, withFetchableUrl } from "./batching/transport.js";
import type { TransportOptions } from "./batching/transport.js";
import type { LogRecord, SpanRecord, WireBatch, WireRecord, WireSpanBatch } from "../core/types.js";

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

/** A log sink and a span sink that share one batch: one queue, one timer and one request for both kinds. */
export interface CombinedSinks {
    /** For the `sinks` of `createTelemetry` or `createLogger`. */
    logs: BatchingSink;
    /** For the `spans` of `createTelemetry`. */
    spans: BatchingSink<SpanRecord>;
    /** Sends the shared batch, records and spans, and resolves when it is delivered or discarded. Never rejects. */
    flush(): Promise<void>;
    /**
     * Disposes both sinks: what is still queued is sent once, without retries, the way `BatchingSink.dispose`
     * sends it. To wait for delivery, `await flush()` first.
     */
    dispose(): void;
}

export interface CombinedSinksConfig<L, S> {
    /** Beacons carry `application/json` when true, and the CORS-safelisted `text/plain` otherwise. */
    beaconAsJson: boolean;
    /** Converts a log record to the item that is queued. */
    mapRecord: (record: LogRecord) => L;
    /** Converts a span to the item that is queued. */
    mapSpan: (span: SpanRecord) => S;
    /** Builds one request body. `dropped` counts the records and spans discarded since the previous body. */
    serialize: (records: L[], spans: S[], dropped: number) => string;
}

/** The shared batch and lifecycle behind `getHttpSinks`, for a body of another shape. */
export function createCombinedSinks<L, S>(
    options: BatchOptions & TransportOptions,
    config: CombinedSinksConfig<L, S>,
): CombinedSinks {
    type Item = { record: L } | { span: S };
    type Input = { record: LogRecord } | { span: SpanRecord };
    const shared = createBatchingSink<Item, Input>({
        ...options,
        ...createFetchTransport({ ...options, beaconAsJson: config.beaconAsJson }),
        map: (input) =>
            "record" in input ? { record: config.mapRecord(input.record) } : { span: config.mapSpan(input.span) },
        serialize: (items, dropped) => {
            const records: L[] = [];
            const spans: S[] = [];
            for (const item of items) {
                if ("record" in item) records.push(item.record);
                else spans.push(item.span);
            }
            return config.serialize(records, spans, dropped);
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

/**
 * A log sink and a span sink that post to one URL in one batch, `{ context, dropped, records, spans }`, with an
 * empty array left out. `createRelayHandler` reads such a body. `maxBatchSize` and `maxQueueSize` count records
 * and spans together, and `dropped` counts both. Flushing either sink flushes the shared batch. Disposing one
 * sink stops what is written to it; the batch is sent and released once both are disposed, or by `dispose`.
 */
export function getHttpSinks(options: HttpSinkOptions): CombinedSinks {
    return createCombinedSinks<WireRecord, SpanRecord>(options, {
        beaconAsJson: false,
        mapRecord: (record) => toWireRecord(record, options.limits),
        mapSpan: toWireSpan,
        // JSON leaves out a field whose value is undefined.
        serialize: (records, spans, dropped) =>
            JSON.stringify({
                context: resolveContext(options.context),
                dropped,
                records: records.length > 0 ? records : undefined,
                spans: spans.length > 0 ? spans : undefined,
            }),
    });
}
