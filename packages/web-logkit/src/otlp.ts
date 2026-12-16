import { toOtlpLogs } from "./otlp-mapping.js";
import type { OtlpAttributeValue } from "./otlp-mapping.js";
import { resolveContext } from "./serialize.js";
import { createBatchingSink } from "./sink.js";
import type { BatchingSink, BatchingSinkOptions } from "./sink.js";
import type { WireRecord } from "./types.js";

export { toOtlpLogs } from "./otlp-mapping.js";
export type {
    OtlpAnyValue,
    OtlpAttributeValue,
    OtlpKeyValue,
    OtlpLogRecord,
    OtlpLogsRequest,
    OtlpMappingOptions,
    OtlpScopeLogs,
} from "./otlp-mapping.js";

export interface OtlpHttpSinkOptions extends BatchingSinkOptions {
    /** Resource attributes, such as `service.name`. */
    resource: Record<string, OtlpAttributeValue>;
    /** Page-level fields added to every record of a batch as attributes. Evaluated when the batch is built. */
    context?: () => Record<string, OtlpAttributeValue>;
}

function droppedNotice(dropped: number, timestamp: number): WireRecord {
    return {
        timestamp,
        level: "warning",
        category: ["web-logkit"],
        template: "Dropped {count} log records",
        message: `Dropped ${dropped} log records`,
        properties: { count: dropped },
    };
}

/**
 * A LogTape sink that posts batches as OTLP/HTTP JSON to a collector's `/v1/logs` endpoint,
 * without the OpenTelemetry SDK.
 */
export function getOtlpHttpSink(options: OtlpHttpSinkOptions): BatchingSink {
    return createBatchingSink({
        ...options,
        beaconAsJson: true,
        serialize: (records, dropped) => {
            const all = dropped > 0 ? [...records, droppedNotice(dropped, Date.now())] : records;
            const attributes: Record<string, OtlpAttributeValue> = {};
            for (const [key, value] of Object.entries(resolveContext(options.context))) {
                if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
                    attributes[key] = value;
                }
            }
            return JSON.stringify(toOtlpLogs(all, options.resource, { attributes }));
        },
    });
}
