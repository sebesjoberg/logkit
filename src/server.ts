import { toOtlpLogs, toOtlpTraces } from "./otlp-mapping.js";
import type { OtlpAttributeValue, OtlpLogsRequest, OtlpTracesRequest } from "./otlp-mapping.js";
import { createRelay, postOtlp } from "./relay.js";
import type { RelayIdentity, RelayHandler } from "./relay.js";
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

// The browser's text may end up in a terminal or a line-based log, so control characters are removed from it:
// C0 (U+0000 to U+001F), DEL (U+007F) and C1 (U+0080 to U+009F), which hold the escape and the 8-bit CSI that start
// a terminal sequence. A name (a key, a category segment or a span name) is one line and keeps none of them. Free
// text (a message, a template, a string value) keeps tab and line feed, because a stack trace runs over lines.
const nameControls = /\p{Cc}/gu;
const textControls = /[^\P{Cc}\t\n]/gu;

function cleanName(text: string, limits: { maxStringLength: number }): string {
    return clip(text.replace(nameControls, ""), limits);
}

function cleanText(text: string, limits: { maxStringLength: number }): string {
    return clip(text.replace(textControls, ""), limits);
}

function isUsableKey(key: string): boolean {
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
        template: cleanText(template ?? message, limits),
        message: cleanText(message, limits),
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

export type { RelayHandler, RelayIdentity } from "./relay.js";

/** What `onLogs` and `onSpans` get besides the batch. */
export interface RelayBatchInfo {
    /** What `identify` returned for this request. */
    attributes: Record<string, OtlpAttributeValue>;
    /** Invalid records or spans that were left out of the batch. */
    rejected: number;
    request: Request;
}

export interface RelayCommonOptions {
    /**
     * Authenticates the request and returns the attributes the server vouches for, such as the tenant and the
     * user, as a plain object. It runs before the body is read, and nothing in the body can replace what it
     * returns. Return a `Response` to refuse the request with it. Anything else (`undefined`, `null`, `false`)
     * refuses it with 401, so `session && { ... }` refuses a caller without a session. Return `{}` for an endpoint
     * that is open to everyone.
     */
    identify: (request: Request) => RelayIdentity | Promise<RelayIdentity>;
    /** Limits for validating a batch of each kind. */
    limits?: { logs?: ParseLimits; spans?: SpanParseLimits };
    /**
     * Largest body in bytes. A larger one is answered 413: from `Content-Length` when there is one, and
     * otherwise as soon as that many bytes have arrived. Default 65536; the sinks stay under 60000.
     */
    maxBodyBytes?: number;
    /**
     * Called with the promise of the delivery, which continues after the 204 has been sent, for a platform that
     * stops an invocation once it has answered: pass `after` from `next/server` or `waitUntil` from
     * `@vercel/functions`. The promise never rejects. A `waitUntil` method on the handler's second argument is
     * used instead when there is one.
     */
    waitUntil?: (delivery: Promise<void>) => void;
    /**
     * Called when a delivery fails (the collector cannot be reached, answers with an error or takes longer than
     * `timeoutMs`, or a callback throws) and when `identify` throws. Default: failures are not reported.
     */
    onError?: (error: unknown, request: Request) => void;
    /**
     * Receives a validated log batch instead of the collector, for a backend that writes to its own store. The
     * text in the batch is the browser's: log it as a property, never as a template.
     */
    onLogs?: (batch: WireBatch, info: RelayBatchInfo) => void | Promise<void>;
    /** Receives a validated span batch instead of the collector. */
    onSpans?: (batch: WireSpanBatch, info: RelayBatchInfo) => void | Promise<void>;
}

/** Forwards to a collector what no callback takes. */
export interface RelayForwardOptions extends RelayCommonOptions {
    /**
     * The collector's OTLP/HTTP base URL, such as `http://collector:4318`, as in `OTEL_EXPORTER_OTLP_ENDPOINT`:
     * `/v1/logs` or `/v1/traces` is added to it.
     */
    otlpEndpoint: string;
    /** Resource attributes the server vouches for, such as `service.name`. */
    resource: Record<string, OtlpAttributeValue>;
    /** Extra headers for the request to the collector, such as its credentials. Evaluated for every request. */
    headers?: () => Record<string, string> | Promise<Record<string, string>>;
    /** Replaces the global `fetch` for the request to the collector. */
    fetch?: typeof fetch;
    /** How long the collector gets to answer. Default 10000. */
    timeoutMs?: number;
}

/** No collector: a batch of a kind that has no callback is answered 400. */
export interface RelayCallbackOptions extends RelayCommonOptions {
    otlpEndpoint?: undefined;
}

export type RelayHandlerOptions = RelayForwardOptions | RelayCallbackOptions;

/**
 * Builds the endpoint that receives what `getHttpSink` and `getHttpSpanSink` post, as a web-standard
 * `(request) => Promise<Response>` for a Next.js or TanStack Start route, Hono, Deno, Bun or a worker. One
 * handler takes both kinds of batch at one URL, and a body may hold both: `records` and `spans` side by side,
 * each read when it is there. It answers 405 to anything but `POST`, 415 to a
 * content type other than `application/json` and `text/plain`, what `identify` refuses with (401 by default),
 * 413 to a body over `maxBodyBytes` while it is still arriving, 400 to a body that `parseLogBatch` or
 * `parseSpanBatch` rejects, and 204 to a valid batch. The batch is then delivered without the page waiting for
 * it: mapped with `batchToOtlpLogs` or `batchToOtlpTraces`, with the attributes `identify` returned, and posted
 * to the collector, or handed to `onLogs` or `onSpans`.
 */
export function createRelayHandler(options: RelayHandlerOptions): RelayHandler {
    const forward = options.otlpEndpoint === undefined ? undefined : options;

    return createRelay(options, (body, attributes, request) => {
        const json = parseJson(body);
        const parsed = json?.value;
        const envelope = isObject(parsed) ? parsed : {};
        const hasSpans = envelope.spans !== undefined;
        // A body without spans is read as records, so what is wrong with it is reported as for a log batch.
        const hasRecords = envelope.records !== undefined || !hasSpans;
        const deliveries: (() => void | Promise<void>)[] = [];

        // The counts would otherwise be lost on the way to the collector: they travel as one record of the relay's own.
        function forwardCounts(target: RelayForwardOptions, kind: string, dropped: number, rejected: number): void {
            if (dropped === 0 && rejected === 0) return;
            const notice: WireRecord = {
                timestamp: Date.now(),
                level: "warn",
                category: ["logkit", "relay"],
                template: "Browser dropped {dropped} {kind} and the relay rejected {rejected}",
                message: `Browser dropped ${dropped} ${kind} and the relay rejected ${rejected}`,
                properties: {},
            };
            // Set last, so an attribute of the same name from `identify` does not replace the relay's own.
            const counts = { ...attributes, dropped, rejected, kind };
            const payload = toOtlpLogs([notice], target.resource, { attributes: counts });
            deliveries.push(() => postOtlp(target, "v1/logs", payload));
        }

        if (hasRecords) {
            const result = parseLogBatch(json === undefined ? body : parsed, options.limits?.logs);
            if (!result.ok) return result;
            const { batch, rejected } = result;
            const { onLogs } = options;
            if (onLogs !== undefined) {
                deliveries.push(() => onLogs(batch, { attributes, rejected, request }));
            } else if (forward === undefined) {
                return fail("invalid_batch", "logs are not accepted here");
            } else {
                const payload = batchToOtlpLogs(batch, { resource: forward.resource, attributes });
                if (batch.records.length > 0) deliveries.push(() => postOtlp(forward, "v1/logs", payload));
                forwardCounts(forward, "logs", batch.dropped, rejected);
            }
        }

        if (hasSpans) {
            const result = parseSpanBatch(parsed, options.limits?.spans);
            if (!result.ok) return result;
            const { rejected } = result;
            // A body has one count of what the browser dropped. When it holds records too, it goes with them.
            const batch = hasRecords ? { ...result.batch, dropped: 0 } : result.batch;
            const { onSpans } = options;
            if (onSpans !== undefined) {
                deliveries.push(() => onSpans(batch, { attributes, rejected, request }));
            } else if (forward === undefined) {
                return fail("invalid_batch", "spans are not accepted here");
            } else {
                const payload = batchToOtlpTraces(batch, { resource: forward.resource, attributes });
                if (batch.spans.length > 0) deliveries.push(() => postOtlp(forward, "v1/traces", payload));
                forwardCounts(forward, "spans", batch.dropped, rejected);
            }
        }

        return {
            ok: true,
            deliver: async () => {
                // Each part is tried, so that records that cannot be delivered do not take the spans with them.
                const failures: unknown[] = [];
                for (const deliverPart of deliveries) {
                    try {
                        await deliverPart();
                    } catch (error) {
                        failures.push(error);
                    }
                }
                if (failures.length > 0) throw failures[0];
            },
        };
    });
}
