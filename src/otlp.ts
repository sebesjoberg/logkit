import { toOtlpLogs, toOtlpTraces } from "./otlp-mapping.js";
import type { OtlpAttributeValue } from "./otlp-mapping.js";
import type { BatchOptions } from "./batcher.js";
import { resolveContext, toWireRecord, toWireSpan } from "./serialize.js";
import type { SerializeLimits } from "./serialize.js";
import { createBatchingSink } from "./sink.js";
import type { BatchingSink } from "./sink.js";
import { createFetchTransport } from "./transport.js";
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

function contextAttributes(
    context: (() => Record<string, OtlpAttributeValue>) | undefined,
): Record<string, OtlpAttributeValue> {
    const attributes: Record<string, OtlpAttributeValue> = {};
    for (const [key, value] of Object.entries(resolveContext(context))) {
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
            attributes[key] = value;
        }
    }
    return attributes;
}

function droppedNotice(dropped: number, timestamp: number): WireRecord {
    return {
        timestamp,
        level: "warn",
        category: ["logkit"],
        template: "Dropped {count} log records",
        message: `Dropped ${dropped} log records`,
        properties: { count: dropped },
    };
}

/**
 * A sink that posts batches as OTLP/HTTP JSON to a collector's `/v1/logs` endpoint,
 * without the OpenTelemetry SDK.
 */
export function getOtlpHttpSink(options: OtlpHttpSinkOptions): BatchingSink {
    return createBatchingSink<WireRecord>({
        ...options,
        ...createFetchTransport({ ...options, beaconAsJson: true }),
        map: (record) => toWireRecord(record, options.limits),
        serialize: (records, dropped) => {
            const all = dropped > 0 ? [...records, droppedNotice(dropped, Date.now())] : records;
            const attributes = contextAttributes(options.context);
            return JSON.stringify(toOtlpLogs(all, options.resource, { attributes }));
        },
    });
}

/**
 * A span sink that posts batches as OTLP/HTTP JSON to a collector's `/v1/traces` endpoint, without the
 * OpenTelemetry SDK. Spans the sink had to discard are not reported.
 */
export function getOtlpHttpSpanSink(options: OtlpHttpSpanSinkOptions): BatchingSink<SpanRecord> {
    return createBatchingSink<SpanRecord, SpanRecord>({
        ...options,
        ...createFetchTransport({ ...options, beaconAsJson: true }),
        map: toWireSpan,
        serialize: (spans) =>
            JSON.stringify(toOtlpTraces(spans, options.resource, { attributes: contextAttributes(options.context) })),
    });
}
