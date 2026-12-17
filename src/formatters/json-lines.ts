import { toJsonSafe, toWireRecord } from "../core/serialize.js";
import type { SerializeLimits } from "../core/serialize.js";
import type { JsonObject, TextFormatter } from "../core/types.js";
import { severities } from "../otlp/mapping.js";

export interface JsonLinesOptions {
    /**
     * Fields written on every line, such as `{ "service.name": "shop-api" }`. They win over a property of the same
     * name, and never replace one of the fixed fields.
     */
    attributes?: Record<string, string | number | boolean>;
    /** The limits for property values, as on the HTTP sink. Default: 8000, 6, 50. */
    limits?: SerializeLimits;
}

/**
 * The fields every line starts with, named as the OTLP mapping names them once a collector or Loki has received
 * them. `trace_id` and `span_id` are written when the record has them. A property never replaces one of these,
 * even when the record has no trace.
 */
const fixedFields = new Set([
    "timestamp",
    "severity_text",
    "severity_number",
    "body",
    "log.record.template",
    "scope.name",
    "trace_id",
    "span_id",
]);

/**
 * One JSON object per line, for a log scraper such as Alloy or Promtail:
 * `{"timestamp":"2026-12-16T10:15:02.123Z","severity_text":"WARN","severity_number":13,"body":"Order 1042 is late",
 * "log.record.template":"Order {OrderId} is late","scope.name":"app.orders","OrderId":1042}`.
 *
 * The fixed fields come first, with the names of the OTLP mapping, so a query in Grafana works whether the records
 * were pushed or scraped. The time is ISO 8601 in UTC with milliseconds. The properties follow at the top level,
 * as in Serilog's CLEF, so `| json | OrderId = 1042` works in Loki. Values go through the same conversion and
 * limits as `toWireRecord`: an error becomes `{ name, message, stack }`, a cycle a marker and a `BigInt` a string.
 * Line breaks are escaped, so every record is one line that `JSON.parse` reads back, and the formatter never throws.
 */
export function jsonLines(options: JsonLinesOptions = {}): TextFormatter {
    return (record) => {
        const wire = toWireRecord(record, options.limits);
        const severity = severities[wire.level];
        const line: JsonObject = {
            // As a Date property is written: ISO 8601 in UTC, and "Invalid Date" rather than a throw.
            timestamp: toJsonSafe(new Date(wire.timestamp)),
            severity_text: severity.text,
            severity_number: severity.number,
            body: wire.message,
            "log.record.template": wire.template,
            "scope.name": wire.category.join("."),
        };
        if (wire.traceId !== undefined) line.trace_id = wire.traceId;
        if (wire.spanId !== undefined) line.span_id = wire.spanId;
        for (const [key, value] of Object.entries(wire.properties)) {
            if (!fixedFields.has(key)) line[key] = value;
        }
        // After the properties, so that an attribute wins over a property of the same name.
        for (const [key, value] of Object.entries(options.attributes ?? {})) {
            if (!fixedFields.has(key)) line[key] = toJsonSafe(value);
        }
        return JSON.stringify(line);
    };
}
