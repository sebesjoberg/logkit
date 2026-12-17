import type { JsonObject, JsonValue, LogLevel } from "../core/types.js";

// What parseLogBatch and parseSpanBatch share: the error shape, and the cleaning of the browser's text and objects.

export type ParseErrorCode = "invalid_json" | "invalid_batch" | "too_many_records" | "invalid_record";

export interface ParseError {
    code: ParseErrorCode;
    message: string;
    /** Index of the offending record, for `invalid_record`. */
    index?: number;
}

export interface ResolvedLimits {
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

export function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The browser's text may end up in a terminal or a line-based log, so control characters are removed from it:
// C0 (U+0000 to U+001F), DEL (U+007F) and C1 (U+0080 to U+009F), which hold the escape and the 8-bit CSI that start
// a terminal sequence. A name (a key, a category segment or a span name) is one line and keeps none of them. Free
// text (a message, a template, a string value) keeps tab and line feed, because a stack trace runs over lines.
const nameControls = /\p{Cc}/gu;
const textControls = /[^\P{Cc}\t\n]/gu;

export function cleanName(text: string, limits: { maxStringLength: number }): string {
    return clip(text.replace(nameControls, ""), limits);
}

export function cleanText(text: string, limits: { maxStringLength: number }): string {
    return clip(text.replace(textControls, ""), limits);
}

export function isUsableKey(key: string): boolean {
    return key !== "" && !forbiddenKeys.has(key);
}

function clip(text: string, limits: { maxStringLength: number }): string {
    return text.length > limits.maxStringLength ? text.slice(0, limits.maxStringLength) : text;
}

function sanitizeValue(value: unknown, limits: ResolvedLimits, depth: number): JsonValue {
    if (typeof value === "string") return cleanText(value, limits);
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

export function sanitizeObject(value: unknown, limits: ResolvedLimits, depth: number): JsonObject {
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

export function fail(code: ParseErrorCode, message: string, index?: number): { ok: false; error: ParseError } {
    return { ok: false, error: index === undefined ? { code, message } : { code, message, index } };
}

export function parseJson(body: unknown): { value: unknown } | undefined {
    if (typeof body !== "string") return { value: body };
    try {
        return { value: JSON.parse(body) };
    } catch {
        return undefined;
    }
}

export function droppedCount(value: unknown): number {
    return typeof value === "number" && Number.isSafeInteger(value) ? Math.max(0, value) : 0;
}
