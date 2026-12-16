import type { JsonObject, JsonValue, WireLogLevel, WireRecord } from "./types.js";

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

export interface OtlpMappingOptions {
    /** Prefix for every attribute that comes from a record's properties, such as `"client."`. Default none. */
    propertyPrefix?: string;
    /** Attributes set on every record after its own, so they win over a property of the same name. */
    attributes?: Record<string, OtlpAttributeValue>;
}

const severities: Record<WireLogLevel, { number: number; text: string }> = {
    trace: { number: 1, text: "TRACE" },
    debug: { number: 5, text: "DEBUG" },
    info: { number: 9, text: "INFO" },
    warning: { number: 13, text: "WARN" },
    error: { number: 17, text: "ERROR" },
    fatal: { number: 21, text: "FATAL" },
};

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
        // Milliseconds padded to nanoseconds as text: the value does not fit a JavaScript number.
        timeUnixNano: `${Math.trunc(record.timestamp)}000000`,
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
