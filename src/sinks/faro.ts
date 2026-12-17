import type { BatchOptions } from "./batching/batcher.js";
import { createCombinedSinks } from "./http.js";
import type { CombinedSinks } from "./http.js";
import { toOtlpTraces } from "../otlp/mapping.js";
import type { OtlpAttributeValue, OtlpTracesRequest } from "../otlp/mapping.js";
import { contextAttributes, droppedNotice, toWireRecord, toWireSpan } from "../core/serialize.js";
import type { SerializeLimits } from "../core/serialize.js";
import type { TransportOptions } from "./batching/transport.js";
import type { JsonValue, LogLevel, SpanRecord, WireRecord } from "../core/types.js";

/** The application that sends, as Faro's `meta.app`. The receiver makes the resource of logs and spans from it. */
export interface FaroApp {
    /** Becomes `service.name`. */
    name: string;
    /** Becomes `service.version`. */
    version?: string;
    /** Becomes `deployment.environment.name`. */
    environment?: string;
    /** Becomes `service.namespace`. */
    namespace?: string;
}

/** One entry of Faro's `logs`. */
export interface FaroLog {
    /** RFC 3339 with milliseconds, in UTC. */
    timestamp: string;
    level: LogLevel;
    message: string;
    /** Properties, category, template and the batch context, each value as text. */
    context: Record<string, string>;
    /** Left out when the record has no trace id. `span_id` is empty when it has no span id. */
    trace?: { trace_id: string; span_id: string };
}

/** The body the Faro sinks post. An empty `logs` or `traces` is left out. */
export interface FaroPayload {
    meta: { app: FaroApp };
    logs?: FaroLog[];
    /** OTLP/HTTP JSON, as the OTLP span sink posts it. */
    traces?: OtlpTracesRequest;
}

export interface FaroSinksOptions extends BatchOptions, TransportOptions {
    /** The application that sends: `meta.app`. */
    app: FaroApp;
    /** Limits applied when record properties are converted to JSON. */
    limits?: SerializeLimits;
    /**
     * Page-level fields, evaluated when the batch is built: added to the `context` of every log as text, and to
     * every span as attributes.
     */
    context?: () => Record<string, OtlpAttributeValue>;
}

function toText(value: JsonValue): string {
    return typeof value === "string" ? value : JSON.stringify(value);
}

/**
 * Maps a wire record to a Faro log. Each property goes into `context`, strings as they are and other values as
 * JSON text; the entries of an `error` object go in one by one, as `error.name`, `error.message` and so on.
 */
function toFaroLog(record: WireRecord): FaroLog {
    const context: Record<string, string> = {};
    for (const [key, value] of Object.entries(record.properties)) {
        if (key === "error" && typeof value === "object" && value !== null && !Array.isArray(value)) {
            for (const [field, part] of Object.entries(value)) context[`error.${field}`] = toText(part);
        } else {
            context[key] = toText(value);
        }
    }
    context["logkit.category"] = record.category.join(".");
    context["log.record.template"] = record.template;
    const log: FaroLog = {
        timestamp: new Date(record.timestamp).toISOString(),
        level: record.level,
        message: record.message,
        context,
    };
    if (record.traceId !== undefined) log.trace = { trace_id: record.traceId, span_id: record.spanId ?? "" };
    return log;
}

function resourceOf(app: FaroApp): Record<string, string> {
    const resource: Record<string, string> = { "service.name": app.name };
    if (app.version) resource["service.version"] = app.version;
    if (app.environment) resource["deployment.environment.name"] = app.environment;
    if (app.namespace) resource["service.namespace"] = app.namespace;
    return resource;
}

/**
 * A log sink and a span sink that post Grafana Faro's payload, records and spans in one request, to a Faro
 * receiver: `faroreceiver` in the OpenTelemetry Collector or `otelcol.receiver.faro` in Alloy. They share one
 * batch, as with `getHttpSinks`. Records go to `logs` and spans to `traces` as OTLP JSON; `dropped` is sent as a
 * warn log. Beacons carry `application/json`, which the receivers require.
 */
export function getFaroSinks(options: FaroSinksOptions): CombinedSinks {
    const resource = resourceOf(options.app);
    return createCombinedSinks<FaroLog, SpanRecord>(options, {
        beaconAsJson: true,
        mapRecord: (record) => toFaroLog(toWireRecord(record, options.limits)),
        mapSpan: toWireSpan,
        serialize: (records, spans, dropped) => {
            const attributes = contextAttributes(options.context);
            const shared: Record<string, string> = {};
            for (const [key, value] of Object.entries(attributes)) shared[key] = String(value);
            if (dropped > 0) records.push(toFaroLog(droppedNotice(dropped, "log records and spans")));
            // The queued logs are copied, not changed: a batch over the byte cap is serialized again, smaller.
            const logs: FaroLog[] = [];
            for (const log of records) logs.push({ ...log, context: { ...log.context, ...shared } });
            const payload: FaroPayload = { meta: { app: options.app } };
            if (logs.length > 0) payload.logs = logs;
            if (spans.length > 0) payload.traces = toOtlpTraces(spans, resource, { attributes });
            return JSON.stringify(payload);
        },
    });
}
