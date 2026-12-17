import { isSpanAttributeValue, isSpanId, isTraceId } from "../core/types.js";
import type { SpanAttributeValue, SpanRecord, WireSpanBatch } from "../core/types.js";
import {
    cleanName,
    cleanText,
    droppedCount,
    fail,
    isObject,
    isUsableKey,
    parseJson,
    sanitizeObject,
} from "./parse-shared.js";
import type { ParseError, ResolvedLimits } from "./parse-shared.js";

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
        kept[attribute] = typeof item === "string" ? cleanText(item, limits) : item;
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
 * characters are removed from every string; string values keep tab and line feed.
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
