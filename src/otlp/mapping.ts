import type { JsonObject, JsonValue, LogLevel, SpanKind, SpanRecord, SpanStatus, WireRecord } from "../core/types.js";

export type OtlpAttributeValue = string | number | boolean;

export type OtlpAnyValue =
    | { stringValue: string }
    | { boolValue: boolean }
    | { intValue: string }
    | { doubleValue: number }
    | { arrayValue: { values: OtlpAnyValue[] } }
    | { kvlistValue: { values: OtlpKeyValue[] } }
    | Record<string, never>;

export interface OtlpKeyValue {
    key: string;
    value: OtlpAnyValue;
}

export interface OtlpLogRecord {
    timeUnixNano: string;
    severityNumber: number;
    severityText: string;
    body: { stringValue: string };
    attributes: OtlpKeyValue[];
    traceId?: string;
    spanId?: string;
}

export interface OtlpScopeLogs {
    scope: { name: string };
    logRecords: OtlpLogRecord[];
}

/** The body of an OTLP/HTTP JSON `POST /v1/logs` request. */
export interface OtlpLogsRequest {
    resourceLogs: {
        resource: { attributes: OtlpKeyValue[] };
        scopeLogs: OtlpScopeLogs[];
    }[];
}

export interface OtlpSpan {
    traceId: string;
    spanId: string;
    parentSpanId?: string;
    name: string;
    /** `SpanKind` as its number: 1 internal, 3 client. */
    kind: number;
    startTimeUnixNano: string;
    endTimeUnixNano: string;
    attributes: OtlpKeyValue[];
    /** `StatusCode` as its number: 1 ok, 2 error. Left out when the status is unset. */
    status?: { code: number };
}

export interface OtlpScopeSpans {
    scope: { name: string };
    spans: OtlpSpan[];
}

/** The body of an OTLP/HTTP JSON `POST /v1/traces` request. */
export interface OtlpTracesRequest {
    resourceSpans: {
        resource: { attributes: OtlpKeyValue[] };
        scopeSpans: OtlpScopeSpans[];
    }[];
}

export interface OtlpTraceMappingOptions {
    /** Attributes set on every span after its own, so they win over a span attribute of the same name. */
    attributes?: Record<string, OtlpAttributeValue>;
}

export interface OtlpMappingOptions {
    /** Prefix for every attribute that comes from a record's properties, such as `"client."`. Default none. */
    propertyPrefix?: string;
    /** Attributes set on every record after its own, so they win over a property of the same name. */
    attributes?: Record<string, OtlpAttributeValue>;
}

/** OTLP's severity of each level. `jsonLines()` writes the same pair, so a query reads both alike. */
export const severities: Record<LogLevel, { number: number; text: string }> = {
    debug: { number: 5, text: "DEBUG" },
    info: { number: 9, text: "INFO" },
    warn: { number: 13, text: "WARN" },
    error: { number: 17, text: "ERROR" },
};

const spanKinds: Record<SpanKind, number> = { internal: 1, client: 3 };
const statusCodes: Record<SpanStatus, number> = { unset: 0, ok: 1, error: 2 };

// Milliseconds to nanoseconds as text: the value does not fit a JavaScript number.
// The field is unsigned, so a time before 1970 or one that is not a number becomes 0, and the largest is the last date.
function toUnixNano(time: number): string {
    if (!(time > 0)) return "0";
    const milliseconds = Math.min(time, 8.64e15);
    const whole = Math.trunc(milliseconds);
    const nanos = Math.min(999_999, Math.round((milliseconds - whole) * 1e6));
    return `${whole}${nanos.toString().padStart(6, "0")}`;
}

function toAnyValue(value: JsonValue): OtlpAnyValue {
    if (value === null) return {};
    if (typeof value === "string") return { stringValue: value };
    if (typeof value === "boolean") return { boolValue: value };
    if (typeof value === "number") {
        return Number.isSafeInteger(value) ? { intValue: value.toString() } : { doubleValue: value };
    }
    if (Array.isArray(value)) return { arrayValue: { values: value.map(toAnyValue) } };
    return { kvlistValue: { values: toKeyValues(value) } };
}

function toKeyValues(object: JsonObject, prefix = ""): OtlpKeyValue[] {
    return Object.entries(object).map(([key, value]) => ({ key: `${prefix}${key}`, value: toAnyValue(value) }));
}

function toLogRecord(record: WireRecord, options: OtlpMappingOptions): OtlpLogRecord {
    const severity = severities[record.level];
    const attributes = new Map<string, OtlpAnyValue>();
    for (const { key, value } of toKeyValues(record.properties, options.propertyPrefix)) attributes.set(key, value);
    attributes.set("log.record.template", { stringValue: record.template });
    for (const [key, value] of Object.entries(options.attributes ?? {})) attributes.set(key, toAnyValue(value));

    const logRecord: OtlpLogRecord = {
        timeUnixNano: toUnixNano(record.timestamp),
        severityNumber: severity.number,
        severityText: severity.text,
        body: { stringValue: record.message },
        attributes: [...attributes].map(([key, value]) => ({ key, value })),
    };
    if (record.traceId !== undefined) logRecord.traceId = record.traceId;
    if (record.spanId !== undefined) logRecord.spanId = record.spanId;
    return logRecord;
}

/**
 * Maps wire records to an OTLP/HTTP JSON logs request. Records are grouped into one scope per category,
 * named by the category joined with dots.
 */
export function toOtlpLogs(
    records: readonly WireRecord[],
    resource: Record<string, OtlpAttributeValue>,
    options: OtlpMappingOptions = {},
): OtlpLogsRequest {
    const scopes = new Map<string, OtlpLogRecord[]>();
    for (const record of records) {
        const scopeName = record.category.join(".");
        const logRecords = scopes.get(scopeName) ?? [];
        logRecords.push(toLogRecord(record, options));
        scopes.set(scopeName, logRecords);
    }
    return {
        resourceLogs: [
            {
                resource: { attributes: toKeyValues(resource) },
                scopeLogs: [...scopes].map(([name, logRecords]) => ({ scope: { name }, logRecords })),
            },
        ],
    };
}

function toSpan(span: SpanRecord, options: OtlpTraceMappingOptions): OtlpSpan {
    const otlpSpan: OtlpSpan = {
        traceId: span.traceId,
        spanId: span.spanId,
        name: span.name,
        kind: spanKinds[span.kind],
        startTimeUnixNano: toUnixNano(span.startTime),
        endTimeUnixNano: toUnixNano(span.endTime),
        attributes: toKeyValues({ ...span.attributes, ...options.attributes }),
    };
    if (span.parentSpanId !== undefined) otlpSpan.parentSpanId = span.parentSpanId;
    if (span.status !== "unset") otlpSpan.status = { code: statusCodes[span.status] };
    return otlpSpan;
}

/** Maps spans to an OTLP/HTTP JSON traces request, in one scope named `logkit`. */
export function toOtlpTraces(
    spans: readonly SpanRecord[],
    resource: Record<string, OtlpAttributeValue>,
    options: OtlpTraceMappingOptions = {},
): OtlpTracesRequest {
    return {
        resourceSpans: [
            {
                resource: { attributes: toKeyValues(resource) },
                scopeSpans: [{ scope: { name: "logkit" }, spans: spans.map((span) => toSpan(span, options)) }],
            },
        ],
    };
}

/** A base URL without the slashes at its end, so that a path can be appended with one. */
export function withoutTrailingSlashes(url: string): string {
    let end = url.length;
    while (end > 0 && url[end - 1] === "/") end--;
    return url.slice(0, end);
}
