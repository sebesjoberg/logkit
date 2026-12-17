import { toOtlpLogs, toOtlpTraces, withoutTrailingSlashes } from "../otlp/mapping.js";
import type { OtlpAttributeValue, OtlpLogsRequest, OtlpTracesRequest } from "../otlp/mapping.js";
import type { BatchOptions } from "./batching/batcher.js";
import { contextAttributes, droppedNotice, toWireRecord, toWireSpan } from "../core/serialize.js";
import type { SerializeLimits } from "../core/serialize.js";
import { createCombinedSinks, getHttpSinks } from "./http.js";
import type { CombinedSinks } from "./http.js";
import { createBatchingSink } from "./batching/sink.js";
import type { BatchingSink } from "./batching/sink.js";
import { createFetchTransport, withFetchableUrl } from "./batching/transport.js";
import type { TransportOptions } from "./batching/transport.js";
import type { Sink, SpanRecord, WireRecord } from "../core/types.js";
import { jsonLines } from "../formatters/json-lines.js";
import { getConsoleSink } from "./console.js";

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
     * Where the server's records go. `"otlp"` (default): to the collector, as OTLP. `"stdout"`: to stdout as JSON
     * lines, with `getConsoleSink({ formatter: jsonLines() })` and `service.name` on every line, for an
     * application whose logs a scraper such as Alloy collects; on a developer's machine too, so what you see is
     * what the scraper gets. Spans go to the collector either way. In a browser it changes nothing: records go to
     * the relay, whose own `logs` option decides where they end up.
     */
    logs?: "otlp" | "stdout";
    /**
     * The collector's OTLP/HTTP base URL, such as `http://collector:4318`. Called on a server only, so it can
     * read an environment variable. When it returns `undefined`, the server sends nothing there: no records with
     * `logs: "otlp"`, and no spans either way.
     */
    otlpEndpoint: () => string | undefined;
    /** Headers for the collector, such as its credentials. Called on a server only, for every request. */
    otlpHeaders?: () => Record<string, string>;
    /** Where the browser posts its batches: the route of `createRelayHandler`. Default `"/api/logkit"`. */
    relayUrl?: string;
}

export interface AppSinks {
    /**
     * A console sink for people, for the `sinks` of `createTelemetry` or `createLogger` next to `logs`. In a browser
     * and on a server with `logs: "otlp"` it is `getConsoleSink()`. On a server with `logs: "stdout"` it writes
     * nothing, because `logs` already writes every record there, and a readable line between the JSON lines would
     * be one the scraper cannot parse.
     */
    console: Sink;
    /**
     * For the `sinks` of `createTelemetry` or `createLogger`: the relay in a browser, and on a server OTLP to the
     * collector or, with `logs: "stdout"`, JSON lines to stdout.
     */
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

/** A sink that has nothing to deliver, with the lifecycle of a batching sink. */
function withoutBatch<R>(sink: (record: R) => void): BatchingSink<R> {
    return Object.assign((record: R) => sink(record), { flush: nothingToFlush, dispose: discard });
}

/**
 * The sinks of an application whose modules run in the browser and on its own server, for one `log.ts` that
 * both sides import: `sinks: [sinks.console, sinks.logs]` whatever the setup. In a browser they post to the
 * application's relay route, which stamps who the user is and forwards to the collector or writes to the server's
 * stdout; records and spans share one batch there, as with `getHttpSinks`. On a server they send spans as OTLP
 * straight to the collector, and records the same way or, with `logs: "stdout"`, as JSON lines to stdout.
 */
export function getAppSinks(options: AppSinksOptions): AppSinks {
    // Only a page has a document. Deno started with --location has a location on a server.
    if (typeof document !== "undefined") {
        return { console: getConsoleSink(), ...getHttpSinks({ url: options.relayUrl ?? "/api/logkit" }) };
    }
    const configured = options.otlpEndpoint();
    const endpoint = configured === undefined ? undefined : withoutTrailingSlashes(configured);
    const resource = { "service.name": options.serviceName };
    const settings = { resource, headers: options.otlpHeaders };
    const stdout = options.logs === "stdout";
    let logs: BatchingSink;
    if (stdout) logs = withoutBatch(getConsoleSink({ formatter: jsonLines({ attributes: resource }) }));
    else if (endpoint === undefined) logs = withoutBatch(discard);
    else logs = getOtlpHttpSink({ ...settings, url: `${endpoint}/v1/logs` });
    const spans: BatchingSink<SpanRecord> =
        endpoint === undefined
            ? withoutBatch(discard)
            : getOtlpHttpSpanSink({ ...settings, url: `${endpoint}/v1/traces` });
    return {
        console: stdout ? discard : getConsoleSink(),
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
