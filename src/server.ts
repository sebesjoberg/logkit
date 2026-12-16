import { toOtlpLogs } from "./otlp-mapping.js";
import type { OtlpAttributeValue, OtlpLogsRequest } from "./otlp-mapping.js";
import { isLogLevel, isSpanId, isTraceId, logLevels } from "./types.js";
import type { JsonObject, JsonValue, LogLevel, WireBatch, WireRecord } from "./types.js";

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
export type { JsonObject, JsonValue, LogLevel, WireBatch, WireRecord } from "./types.js";

export interface ParseLimits {
    /** A batch with more records is rejected. Default 100. */
    maxRecords?: number;
    /** Longer strings are cut. Default 8000. */
    maxStringLength?: number;
    /** Values nested deeper inside `properties` or `context` are replaced by a marker. Default 6. */
    maxDepth?: number;
    /** Keys kept per object and items kept per array. Default 50. */
    maxEntries?: number;
    /** Segments kept per category. Default 10. */
    maxCategoryDepth?: number;
    /** A record with any other level is invalid. Default: every level. */
    allowedLevels?: readonly LogLevel[];
    /**
     * What one invalid record does: `"drop"` leaves it out and counts it in `rejected`, `"reject"` fails the
     * whole batch with `invalid_record`. Default `"drop"`.
     */
    invalidRecords?: "drop" | "reject";
}

export type ParseErrorCode = "invalid_json" | "invalid_batch" | "too_many_records" | "invalid_record";

export interface ParseError {
    code: ParseErrorCode;
    message: string;
    /** Index of the offending record, for `invalid_record`. */
    index?: number;
}

export type ParseResult =
    | {
          ok: true;
          batch: WireBatch;
          /** Invalid records left out of `batch`. Always 0 with `invalidRecords: "reject"`. */
          rejected: number;
      }
    | { ok: false; error: ParseError };

interface ResolvedLimits {
    maxRecords: number;
    maxStringLength: number;
    maxDepth: number;
    maxEntries: number;
    maxCategoryDepth: number;
    allowedLevels: readonly LogLevel[];
}

const truncatedMarker = "[Truncated]";
// Assigning these keys on a plain object would touch its prototype instead of adding a field.
const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clip(text: string, limits: ResolvedLimits): string {
    return text.length > limits.maxStringLength ? text.slice(0, limits.maxStringLength) : text;
}

function sanitizeValue(value: unknown, limits: ResolvedLimits, depth: number): JsonValue {
    if (typeof value === "string") return clip(value, limits);
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (Array.isArray(value)) {
        if (depth >= limits.maxDepth) return truncatedMarker;
        return value.slice(0, limits.maxEntries).map((item) => sanitizeValue(item, limits, depth + 1));
    }
    if (isObject(value)) {
        if (depth >= limits.maxDepth) return truncatedMarker;
        return sanitizeObject(value, limits, depth + 1);
    }
    return null;
}

function sanitizeObject(value: unknown, limits: ResolvedLimits, depth: number): JsonObject {
    const result: JsonObject = {};
    if (!isObject(value)) return result;
    let count = 0;
    for (const [key, item] of Object.entries(value)) {
        if (count >= limits.maxEntries) break;
        if (forbiddenKeys.has(key)) continue;
        result[clip(key, limits)] = sanitizeValue(item, limits, depth);
        count++;
    }
    return result;
}

function parseRecord(value: unknown, limits: ResolvedLimits): WireRecord | string {
    if (!isObject(value)) return "record is not an object";
    const { timestamp, level, category, template, message, properties, traceId, spanId } = value;
    if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp < 0) return "timestamp is not valid";
    if (!isLogLevel(level) || !limits.allowedLevels.includes(level)) return "level is not allowed";
    if (!Array.isArray(category)) return "category is not an array";
    const segments: string[] = [];
    for (const segment of category.slice(0, limits.maxCategoryDepth)) {
        if (typeof segment !== "string") return "category is not an array of strings";
        segments.push(clip(segment, limits));
    }
    if (typeof message !== "string") return "message is not a string";
    if (template !== undefined && typeof template !== "string") return "template is not a string";

    const record: WireRecord = {
        timestamp,
        level,
        category: segments,
        template: clip(template ?? message, limits),
        message: clip(message, limits),
        properties: sanitizeObject(properties, limits, 1),
    };
    if (isTraceId(traceId)) record.traceId = traceId;
    if (isSpanId(spanId)) record.spanId = spanId;
    return record;
}

function fail(code: ParseErrorCode, message: string, index?: number): ParseResult {
    return { ok: false, error: index === undefined ? { code, message } : { code, message, index } };
}

/**
 * Validates a log batch received from a browser. The input is untrusted: unknown fields are discarded,
 * strings are cut, nesting is capped, and a body that does not have the wire shape is rejected. A record that
 * is not valid is left out and counted, unless `invalidRecords` is `"reject"`.
 * @param body The request body, as text or as already-parsed JSON.
 */
export function parseLogBatch(body: unknown, limits: ParseLimits = {}): ParseResult {
    const resolved: ResolvedLimits = {
        maxRecords: limits.maxRecords ?? 100,
        maxStringLength: limits.maxStringLength ?? 8000,
        maxDepth: limits.maxDepth ?? 6,
        maxEntries: limits.maxEntries ?? 50,
        maxCategoryDepth: limits.maxCategoryDepth ?? 10,
        allowedLevels: limits.allowedLevels ?? logLevels,
    };

    let parsed: unknown = body;
    if (typeof body === "string") {
        try {
            parsed = JSON.parse(body);
        } catch {
            return fail("invalid_json", "body is not valid JSON");
        }
    }
    if (!isObject(parsed)) return fail("invalid_batch", "body is not an object");
    if (!Array.isArray(parsed.records)) return fail("invalid_batch", "records is not an array");
    if (parsed.records.length > resolved.maxRecords) {
        return fail("too_many_records", `more than ${resolved.maxRecords} records`);
    }

    const records: WireRecord[] = [];
    let rejected = 0;
    for (const [index, candidate] of parsed.records.entries()) {
        const record = parseRecord(candidate, resolved);
        if (typeof record !== "string") records.push(record);
        else if (limits.invalidRecords === "reject") return fail("invalid_record", record, index);
        else rejected++;
    }
    const dropped = typeof parsed.dropped === "number" && Number.isSafeInteger(parsed.dropped) ? parsed.dropped : 0;
    return {
        ok: true,
        batch: { context: sanitizeObject(parsed.context, resolved, 1), dropped: Math.max(0, dropped), records },
        rejected,
    };
}

export interface RelayOtlpOptions {
    /** Resource attributes the server vouches for, such as `service.name`. */
    resource: Record<string, OtlpAttributeValue>;
    /** Attributes the server stamps on every record, such as the authenticated user or tenant. */
    attributes?: Record<string, OtlpAttributeValue>;
    /** Prefix for everything the browser supplied. Default `"client."`. */
    clientPrefix?: string;
}

/**
 * Maps a parsed batch to an OTLP logs request for forwarding to a collector. Everything the browser supplied
 * (record properties and batch context) goes under the client prefix, so it cannot replace a server attribute.
 */
export function batchToOtlpLogs(batch: WireBatch, options: RelayOtlpOptions): OtlpLogsRequest {
    const records = batch.records.map((record) => ({
        ...record,
        properties: { ...batch.context, ...record.properties },
    }));
    return toOtlpLogs(records, options.resource, {
        propertyPrefix: options.clientPrefix ?? "client.",
        attributes: options.attributes,
    });
}
