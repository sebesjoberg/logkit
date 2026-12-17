import { toOtlpLogs, toOtlpTraces, withoutTrailingSlashes } from "./otlp-mapping.js";
import type { OtlpAttributeValue, OtlpLogsRequest, OtlpTracesRequest } from "./otlp-mapping.js";
import type { BatchOptions } from "./batcher.js";
import { contextAttributes, droppedNotice, toWireRecord, toWireSpan } from "./serialize.js";
import type { SerializeLimits } from "./serialize.js";
import { createCombinedSinks, getHttpSinks } from "./http-sinks.js";
import type { CombinedSinks } from "./http-sinks.js";
import { createBatchingSink } from "./sink.js";
import type { BatchingSink } from "./sink.js";
import { createFetchTransport, withFetchableUrl } from "./transport.js";
import type { TransportOptions } from "./transport.js";
import type { SpanRecord, WireRecord } from "./types.js";

export { toOtlpLogs, toOtlpTraces } from "./otlp-mapping.js";
export type {
    OtlpAnyValue,
    OtlpAttributeValue,
    OtlpKeyValue,
    OtlpLogRecord,
    OtlpLogsRequest,
    OtlpMappingOptions,
    OtlpScopeLogs,
    OtlpScopeSpans,
    OtlpSpan,
    OtlpTraceMappingOptions,
    OtlpTracesRequest,
} from "./otlp-mapping.js";

export interface OtlpHttpSinkOptions extends BatchOptions, TransportOptions {
    /** Limits applied when record properties are converted to JSON. */
    limits?: SerializeLimits;
    /** Resource attributes, such as `service.name`. */
    resource: Record<string, OtlpAttributeValue>;
    /** Page-level fields added to every record of a batch as attributes. Evaluated when the batch is built. */
    context?: () => Record<string, OtlpAttributeValue>;
}

export interface OtlpHttpSpanSinkOptions extends BatchOptions, TransportOptions {
    /** Resource attributes, such as `service.name`. */
    resource: Record<string, OtlpAttributeValue>;
    /** Page-level fields added to every span of a batch as attributes. Evaluated when the batch is built. */
    context?: () => Record<string, OtlpAttributeValue>;
}

/**
 * A sink that posts batches as OTLP/HTTP JSON to a collector's `/v1/logs` endpoint,
 * without the OpenTelemetry SDK.
 */
export function getOtlpHttpSink(options: OtlpHttpSinkOptions): BatchingSink {
    const sink = createBatchingSink<WireRecord>({
        ...options,
        ...createFetchTransport({ ...options, beaconAsJson: true }),
        map: (record) => toWireRecord(record, options.limits),
        serialize: (records, dropped) => {
            const all = dropped > 0 ? [...records, droppedNotice(dropped, "log records")] : records;
            const attributes = contextAttributes(options.context);
            return JSON.stringify(toOtlpLogs(all, options.resource, { attributes }));
        },
    });
    return withFetchableUrl(sink, options);
}

/**
 * A span sink that posts batches as OTLP/HTTP JSON to a collector's `/v1/traces` endpoint, without the
 * OpenTelemetry SDK. Spans the sink had to discard are not reported: OTLP traces have no place for the count.
 * `getOtlpHttpSinks` reports them as a log record.
 */
export function getOtlpHttpSpanSink(options: OtlpHttpSpanSinkOptions): BatchingSink<SpanRecord> {
    const sink = createBatchingSink<SpanRecord, SpanRecord>({
        ...options,
        ...createFetchTransport({ ...options, beaconAsJson: true }),
        map: toWireSpan,
        serialize: (spans) =>
            JSON.stringify(toOtlpTraces(spans, options.resource, { attributes: contextAttributes(options.context) })),
    });
    return withFetchableUrl(sink, options);
}

/** The body `getOtlpHttpSinks` posts: an OTLP logs request, a traces request, or both in one object. */
export type OtlpCombinedRequest = Partial<OtlpLogsRequest> & Partial<OtlpTracesRequest>;

/**
 * A log sink and a span sink that post OTLP/HTTP JSON to one URL in one batch: `resourceLogs` and
 * `resourceSpans` in one body, with an empty part left out. A collector takes the two at different paths, so
 * the URL is a route of your own backend that passes each part on to its path. Records and spans the sinks had
 * to discard are reported together as one `warn` record in the category `logkit`. Otherwise as `getHttpSinks`.
 */
export function getOtlpHttpSinks(options: OtlpHttpSinkOptions): CombinedSinks {
    return createCombinedSinks<WireRecord, SpanRecord>(options, {
        beaconAsJson: true,
        mapRecord: (record) => toWireRecord(record, options.limits),
        mapSpan: toWireSpan,
        serialize: (records, spans, dropped) => {
            const logs = dropped > 0 ? [...records, droppedNotice(dropped, "log records and spans")] : records;
            const mapping = { attributes: contextAttributes(options.context) };
            const body: OtlpCombinedRequest = {};
            if (logs.length > 0) body.resourceLogs = toOtlpLogs(logs, options.resource, mapping).resourceLogs;
            if (spans.length > 0) body.resourceSpans = toOtlpTraces(spans, options.resource, mapping).resourceSpans;
            return JSON.stringify(body);
        },
    });
}

export interface AppSinksOptions {
    /** The `service.name` of what the server sends. What the browser sends is named by the relay. */
    serviceName: string;
    /**
     * The collector's OTLP/HTTP base URL, such as `http://collector:4318`. Called on a server only, so it can
     * read an environment variable. When it returns `undefined`, the server sends nothing.
     */
    otlpEndpoint: () => string | undefined;
    /** Headers for the collector, such as its credentials. Called on a server only, for every request. */
    otlpHeaders?: () => Record<string, string>;
    /** Where the browser posts its batches: the route of `createRelayHandler`. Default `"/api/logkit"`. */
    relayUrl?: string;
}

export interface AppSinks {
    /** For the `sinks` of `createTelemetry` or `createLogger`. */
    logs: BatchingSink;
    /** For the `spans` of `createTelemetry`. */
    spans: BatchingSink<SpanRecord>;
    /** Sends what both sinks hold and resolves when it is delivered or discarded. Never rejects. */
    flush(): Promise<void>;
    /**
     * Disposes both sinks, which sends what they still hold once, without retries. To wait for delivery,
     * `await flush()` first.
     */
    dispose(): void;
}

function discard(): void {}

async function nothingToFlush(): Promise<void> {}

/**
 * The sinks of an application whose modules run in the browser and on its own server, for one `log.ts` that
 * both sides import. In a browser they post to the application's relay route, which stamps who the user is and
 * forwards to the collector; records and spans share one batch there, as with `getHttpSinks`. On a server they
 * send OTLP straight to the collector, records and spans each in their own batch.
 */
export function getAppSinks(options: AppSinksOptions): AppSinks {
    // Only a page has a document. Deno started with --location has a location on a server.
    if (typeof document !== "undefined") return getHttpSinks({ url: options.relayUrl ?? "/api/logkit" });
    const configured = options.otlpEndpoint();
    const endpoint = configured === undefined ? undefined : withoutTrailingSlashes(configured);
    const settings = { resource: { "service.name": options.serviceName }, headers: options.otlpHeaders };
    const logs: BatchingSink =
        endpoint === undefined
            ? Object.assign(discard, { flush: nothingToFlush, dispose: discard })
            : getOtlpHttpSink({ ...settings, url: `${endpoint}/v1/logs` });
    const spans: BatchingSink<SpanRecord> =
        endpoint === undefined
            ? Object.assign(discard, { flush: nothingToFlush, dispose: discard })
            : getOtlpHttpSpanSink({ ...settings, url: `${endpoint}/v1/traces` });
    return {
        logs,
        spans,
        flush: async () => {
            await Promise.all([logs.flush(), spans.flush()]);
        },
        dispose: () => {
            logs.dispose();
            spans.dispose();
        },
    };
}
