import { toOtlpLogs, toOtlpTraces } from "./otlp-mapping.js";
import type { OtlpAttributeValue, OtlpLogsRequest, OtlpTracesRequest } from "./otlp-mapping.js";
import { isLogLevel, isSpanAttributeValue, isSpanId, isTraceId, logLevels } from "./types.js";
import type {
    JsonObject,
    JsonValue,
    LogLevel,
    SpanAttributeValue,
    SpanRecord,
    WireBatch,
    WireRecord,
    WireSpanBatch,
} from "./types.js";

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
export type {
    JsonObject,
    JsonValue,
    LogLevel,
    SpanAttributeValue,
    SpanKind,
    SpanRecord,
    SpanStatus,
    WireBatch,
    WireRecord,
    WireSpanBatch,
} from "./types.js";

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

// A name is a key, a category segment or a span name: it is shown and matched on, so it carries no ASCII control
// characters (U+0000 to U+001F, and U+007F).
function cleanName(text: string, limits: { maxStringLength: number }): string {
    let clean = "";
    for (const character of text) {
        const code = character.charCodeAt(0);
        if (code > 0x1f && code !== 0x7f) clean += character;
    }
    return clip(clean, limits);
}

function isUsableKey(key: string): boolean {
    return key !== "" && !forbiddenKeys.has(key);
}

function clip(text: string, limits: { maxStringLength: number }): string {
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
        const name = cleanName(key, limits);
        if (!isUsableKey(name)) continue;
        result[name] = sanitizeValue(item, limits, depth);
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
        const name = cleanName(segment, limits);
        if (name !== "") segments.push(name);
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

function fail(code: ParseErrorCode, message: string, index?: number): { ok: false; error: ParseError } {
    return { ok: false, error: index === undefined ? { code, message } : { code, message, index } };
}

function parseJson(body: unknown): { value: unknown } | undefined {
    if (typeof body !== "string") return { value: body };
    try {
        return { value: JSON.parse(body) };
    } catch {
        return undefined;
    }
}

function droppedCount(value: unknown): number {
    return typeof value === "number" && Number.isSafeInteger(value) ? Math.max(0, value) : 0;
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

    const json = parseJson(body);
    if (json === undefined) return fail("invalid_json", "body is not valid JSON");
    const parsed = json.value;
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
    return {
        ok: true,
        batch: { context: sanitizeObject(parsed.context, resolved, 1), dropped: droppedCount(parsed.dropped), records },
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

export interface SpanParseLimits {
    /** A batch with more spans is rejected. Default 100. */
    maxRecords?: number;
    /** Longer names, attribute keys and string values are cut. Default 8000. */
    maxStringLength?: number;
    /** Attributes kept per span. Default 50. */
    maxAttributes?: number;
    /** Values nested deeper inside `context` are replaced by a marker. Default 6. */
    maxDepth?: number;
    /** Keys kept per object and items kept per array inside `context`. Default 50. */
    maxEntries?: number;
    /** A span that lasted longer is invalid. Default 3 600 000, one hour. */
    maxDurationMs?: number;
    /**
     * A span that started longer ago than this, or ended further than this into the future, by the server's
     * clock, is invalid. Default 86 400 000, one day.
     */
    maxAgeMs?: number;
    /**
     * What one invalid span does: `"drop"` leaves it out and counts it in `rejected`, `"reject"` fails the
     * whole batch with `invalid_record`. Default `"drop"`.
     */
    invalidRecords?: "drop" | "reject";
}

export type SpanParseResult =
    | {
          ok: true;
          batch: WireSpanBatch;
          /** Invalid spans left out of `batch`. Always 0 with `invalidRecords: "reject"`. */
          rejected: number;
      }
    | { ok: false; error: ParseError };

interface ResolvedSpanLimits {
    maxStringLength: number;
    maxAttributes: number;
    maxDurationMs: number;
    earliestStart: number;
    latestEnd: number;
}

function isTime(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value);
}

function parseSpan(value: unknown, limits: ResolvedSpanLimits): SpanRecord | string {
    if (!isObject(value)) return "span is not an object";
    const { traceId, spanId, parentSpanId, name, kind, startTime, endTime, status, attributes } = value;
    if (!isTraceId(traceId)) return "traceId is not valid";
    if (!isSpanId(spanId)) return "spanId is not valid";
    if (parentSpanId !== undefined && (!isSpanId(parentSpanId) || parentSpanId === spanId)) {
        return "parentSpanId is not valid";
    }
    if (typeof name !== "string") return "name is not a string";
    const spanName = cleanName(name, limits);
    if (spanName.trim() === "") return "name has no text in it";
    if (kind !== "client" && kind !== "internal") return "kind is not allowed";
    if (status !== "unset" && status !== "ok" && status !== "error") return "status is not allowed";
    if (!isTime(startTime) || !isTime(endTime)) return "startTime or endTime is not a number";
    if (startTime < 0) return "startTime is negative";
    if (endTime < startTime) return "endTime is before startTime";
    if (endTime - startTime > limits.maxDurationMs) return "span is longer than allowed";
    if (startTime < limits.earliestStart || endTime > limits.latestEnd)
        return "span is too far from the server's clock";
    if (attributes !== undefined && !isObject(attributes)) return "attributes is not an object";

    const kept: Record<string, SpanAttributeValue> = {};
    let count = 0;
    for (const [key, item] of Object.entries(attributes ?? {})) {
        if (count >= limits.maxAttributes) break;
        const attribute = cleanName(key, limits);
        if (!isUsableKey(attribute) || !isSpanAttributeValue(item)) continue;
        kept[attribute] = typeof item === "string" ? clip(item, limits) : item;
        count++;
    }
    const span: SpanRecord = {
        traceId,
        spanId,
        name: spanName,
        kind,
        startTime,
        endTime,
        status,
        attributes: kept,
    };
    return parentSpanId === undefined ? span : { ...span, parentSpanId };
}

/**
 * Validates a span batch received from a browser. The input is untrusted: a span whose ids, name, kind, status
 * or times are not valid is left out and counted, unless `invalidRecords` is `"reject"`. Unknown fields and
 * attributes that are not a string, a finite number or a boolean are discarded, strings are cut, and control
 * characters are removed from the name and from attribute keys.
 * @param body The request body, as text or as already-parsed JSON.
 */
export function parseSpanBatch(body: unknown, limits: SpanParseLimits = {}): SpanParseResult {
    const maxRecords = limits.maxRecords ?? 100;
    const maxAgeMs = limits.maxAgeMs ?? 86_400_000;
    const now = Date.now();
    const resolved: ResolvedSpanLimits = {
        maxStringLength: limits.maxStringLength ?? 8000,
        maxAttributes: limits.maxAttributes ?? 50,
        maxDurationMs: limits.maxDurationMs ?? 3_600_000,
        earliestStart: now - maxAgeMs,
        latestEnd: now + maxAgeMs,
    };

    const json = parseJson(body);
    if (json === undefined) return fail("invalid_json", "body is not valid JSON");
    const parsed = json.value;
    if (!isObject(parsed)) return fail("invalid_batch", "body is not an object");
    if (!Array.isArray(parsed.spans)) return fail("invalid_batch", "spans is not an array");
    if (parsed.spans.length > maxRecords) return fail("too_many_records", `more than ${maxRecords} spans`);

    const spans: SpanRecord[] = [];
    let rejected = 0;
    for (const [index, candidate] of parsed.spans.entries()) {
        const span = parseSpan(candidate, resolved);
        if (typeof span !== "string") spans.push(span);
        else if (limits.invalidRecords === "reject") return fail("invalid_record", span, index);
        else rejected++;
    }
    const contextLimits: ResolvedLimits = {
        maxRecords,
        maxStringLength: resolved.maxStringLength,
        maxDepth: limits.maxDepth ?? 6,
        maxEntries: limits.maxEntries ?? 50,
        maxCategoryDepth: 0,
        allowedLevels: [],
    };
    return {
        ok: true,
        batch: {
            context: sanitizeObject(parsed.context, contextLimits, 1),
            dropped: droppedCount(parsed.dropped),
            spans,
        },
        rejected,
    };
}

/**
 * Maps a parsed span batch to an OTLP traces request for forwarding to a collector. The resource comes from
 * the server alone. Span attributes keep their names, because trace backends read them by name, and the batch
 * context goes under the client prefix. A span attribute or context field whose name is a key of `resource` or
 * of `attributes` is left out, so nothing the server stamps appears with a value the browser chose.
 */
export function batchToOtlpTraces(batch: WireSpanBatch, options: RelayOtlpOptions): OtlpTracesRequest {
    const prefix = options.clientPrefix ?? "client.";
    const stamped = new Set([...Object.keys(options.resource), ...Object.keys(options.attributes ?? {})]);
    const context: [string, SpanAttributeValue][] = [];
    for (const [key, value] of Object.entries(batch.context)) {
        if (isSpanAttributeValue(value)) context.push([`${prefix}${key}`, value]);
    }
    const spans = batch.spans.map((span) => ({
        ...span,
        attributes: Object.fromEntries(
            [...Object.entries(span.attributes), ...context].filter(([key]) => !stamped.has(key)),
        ),
    }));
    return toOtlpTraces(spans, options.resource, { attributes: options.attributes });
}
