import { isSpanAttributeValue, isSpanId, isTraceId } from "./types.js";
import type { JsonObject, JsonValue, LogRecord, SpanAttributeValue, SpanRecord, WireRecord } from "./types.js";

export interface SerializeLimits {
    /** Longer strings are cut to this length, ending in `...[truncated]`. Default 8000. */
    maxStringLength?: number;
    /** Objects nested deeper than this are replaced by a marker. Default 6. */
    maxDepth?: number;
    /** Maximum array items or object keys kept per container. Default 50. */
    maxEntries?: number;
}

interface ResolvedLimits {
    maxStringLength: number;
    maxDepth: number;
    maxEntries: number;
}

const truncatedMarker = "[Truncated]";
const circularMarker = "[Circular]";
const unserializableMarker = "[Unserializable]";

function resolveLimits(limits: SerializeLimits | undefined): ResolvedLimits {
    return {
        maxStringLength: limits?.maxStringLength ?? 8000,
        maxDepth: limits?.maxDepth ?? 6,
        maxEntries: limits?.maxEntries ?? 50,
    };
}

const cutMarker = "...[truncated]";

// The result stays within the limit, marker included, so a receiver with the same limit does not cut the marker off.
function truncate(text: string, maxLength: number): string {
    if (text.length <= maxLength) return text;
    if (maxLength <= cutMarker.length) return text.slice(0, maxLength);
    return text.slice(0, maxLength - cutMarker.length) + cutMarker;
}

function serializeError(error: Error, limits: ResolvedLimits, seen: Set<object>, depth: number): JsonObject {
    const serialized: JsonObject = {
        name: truncate(String(error.name), limits.maxStringLength),
        message: truncate(String(error.message), limits.maxStringLength),
    };
    if (typeof error.stack === "string") serialized.stack = truncate(error.stack, limits.maxStringLength);
    if (error.cause !== undefined) serialized.cause = serializeValue(error.cause, limits, seen, depth + 1);
    return serialized;
}

function serializeEntries(
    entries: Iterable<readonly [string, unknown]>,
    limits: ResolvedLimits,
    seen: Set<object>,
    depth: number,
): JsonObject {
    const result: JsonObject = {};
    let count = 0;
    for (const [key, value] of entries) {
        if (count >= limits.maxEntries) {
            result["..."] = truncatedMarker;
            break;
        }
        if (value === undefined) continue;
        result[key] = serializeValue(value, limits, seen, depth + 1);
        count++;
    }
    return result;
}

function* ownEntries(value: object): Generator<readonly [string, unknown]> {
    for (const key of Object.keys(value)) {
        let property: unknown;
        try {
            property = Reflect.get(value, key);
        } catch {
            property = unserializableMarker;
        }
        yield [key, property];
    }
}

function* mapEntries(map: Map<unknown, unknown>): Generator<readonly [string, unknown]> {
    for (const [key, value] of map) yield [String(key), value];
}

function serializeObject(value: object, limits: ResolvedLimits, seen: Set<object>, depth: number): JsonValue {
    if (value instanceof Error) return serializeError(value, limits, seen, depth);
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
    if (typeof URL !== "undefined" && value instanceof URL) return truncate(value.href, limits.maxStringLength);
    if (typeof Node !== "undefined" && value instanceof Node) return `[${value.nodeName}]`;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
        return `[${value.constructor.name} ${value.byteLength} bytes]`;
    if (depth >= limits.maxDepth) return truncatedMarker;
    if (Array.isArray(value) || value instanceof Set) {
        const items: JsonValue[] = [];
        for (const item of value) {
            if (items.length >= limits.maxEntries) {
                items.push(truncatedMarker);
                break;
            }
            items.push(serializeValue(item, limits, seen, depth + 1));
        }
        return items;
    }
    if (value instanceof Map) return serializeEntries(mapEntries(value), limits, seen, depth);
    return serializeEntries(ownEntries(value), limits, seen, depth);
}

function serializeValue(value: unknown, limits: ResolvedLimits, seen: Set<object>, depth: number): JsonValue {
    switch (typeof value) {
        case "string":
            return truncate(value, limits.maxStringLength);
        case "number":
            return Number.isFinite(value) ? value : String(value);
        case "boolean":
            return value;
        case "bigint":
            return value.toString();
        case "symbol":
            return value.toString();
        case "function":
            return `[Function ${value.name || "anonymous"}]`;
        case "undefined":
            return null;
        case "object":
            break;
    }
    if (value === null) return null;
    if (seen.has(value)) return circularMarker;
    seen.add(value);
    try {
        return serializeObject(value, limits, seen, depth);
    } catch {
        return unserializableMarker;
    } finally {
        seen.delete(value);
    }
}

/** Converts any value to plain JSON data: Errors become objects, cycles and exotic values become markers. */
export function toJsonSafe(value: unknown, limits?: SerializeLimits): JsonValue {
    return serializeValue(value, resolveLimits(limits), new Set(), 0);
}

/** Evaluates a context callback to plain JSON data; a callback that throws yields no context. */
export function resolveContext(context: (() => Record<string, unknown>) | undefined): JsonObject {
    if (context === undefined) return {};
    try {
        const safe = toJsonSafe(context());
        return typeof safe === "object" && safe !== null && !Array.isArray(safe) ? safe : {};
    } catch {
        return {};
    }
}

/** Evaluates a context callback and keeps the values an attribute can carry as they are: strings, numbers, booleans. */
export function contextAttributes(
    context: (() => Record<string, string | number | boolean>) | undefined,
): Record<string, string | number | boolean> {
    const attributes: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(resolveContext(context))) {
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
            attributes[key] = value;
        }
    }
    return attributes;
}

/** Maps a record to the wire shape, lifting `traceId` and `spanId` out of the properties. */
export function toWireRecord(record: LogRecord, limits?: SerializeLimits): WireRecord {
    const resolved = resolveLimits(limits);
    const { traceId, spanId, ...rest } = record.properties;
    const properties = serializeEntries(ownEntries(rest), resolved, new Set(), 0);
    const wire: WireRecord = {
        timestamp: record.timestamp,
        level: record.level,
        category: [...record.category],
        template: truncate(record.template, resolved.maxStringLength),
        message: truncate(record.message, resolved.maxStringLength),
        properties,
    };
    if (isTraceId(traceId)) wire.traceId = traceId;
    else if (traceId !== undefined) properties.traceId = serializeValue(traceId, resolved, new Set(), 1);
    if (isSpanId(spanId)) wire.spanId = spanId;
    else if (spanId !== undefined) properties.spanId = serializeValue(spanId, resolved, new Set(), 1);
    return wire;
}

/** A warn record that reports how many items a network sink discarded since its previous request. */
export function droppedNotice(dropped: number, what: string): WireRecord {
    return {
        timestamp: Date.now(),
        level: "warn",
        category: ["logkit"],
        template: `Dropped {count} ${what}`,
        message: `Dropped ${dropped} ${what}`,
        properties: { count: dropped },
    };
}

/** Copies a span, keeping only the attributes JSON can carry as they are: strings, booleans and finite numbers. */
export function toWireSpan(span: SpanRecord): SpanRecord {
    const attributes: Record<string, SpanAttributeValue> = {};
    for (const [key, value] of Object.entries(span.attributes)) {
        if (isSpanAttributeValue(value)) attributes[key] = value;
    }
    return { ...span, attributes };
}
