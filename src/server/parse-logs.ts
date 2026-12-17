import { isLogLevel, isSpanId, isTraceId, logLevels } from "../core/types.js";
import type { LogLevel, WireBatch, WireRecord } from "../core/types.js";
import { cleanName, cleanText, droppedCount, fail, isObject, parseJson, sanitizeObject } from "./parse-shared.js";
import type { ParseError, ResolvedLimits } from "./parse-shared.js";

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

export type ParseResult =
    | {
          ok: true;
          batch: WireBatch;
          /** Invalid records left out of `batch`. Always 0 with `invalidRecords: "reject"`. */
          rejected: number;
      }
    | { ok: false; error: ParseError };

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
        template: cleanText(template ?? message, limits),
        message: cleanText(message, limits),
        properties: sanitizeObject(properties, limits, 1),
    };
    if (isTraceId(traceId)) record.traceId = traceId;
    if (isSpanId(spanId)) record.spanId = spanId;
    return record;
}

/**
 * Validates a log batch received from a browser. The input is untrusted: unknown fields are discarded,
 * strings are cut, nesting is capped, and a body that does not have the wire shape is rejected. Control characters
 * are removed from every string; the message, the template and string values keep tab and line feed. A record that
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
