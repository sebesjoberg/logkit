import { toOtlpLogs } from "../otlp/mapping.js";
import type { OtlpAttributeValue } from "../otlp/mapping.js";
import type { JsonObject, LogRecord, Sink, WireBatch, WireRecord, WireSpanBatch } from "../core/types.js";
import { parseLogBatch } from "./parse-logs.js";
import type { ParseLimits } from "./parse-logs.js";
import { fail, isObject, parseJson } from "./parse-shared.js";
import { parseSpanBatch } from "./parse-spans.js";
import type { SpanParseLimits } from "./parse-spans.js";
import { createRelay, postOtlp } from "./relay.js";
import type { RelayHandler, RelayIdentity } from "./relay.js";
import { batchToOtlpLogs, batchToOtlpTraces } from "./to-otlp.js";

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
    /**
     * Writes the browser's records to this sink instead of forwarding them, for an application whose logs are
     * collected from stdout: `getConsoleSink({ formatter: jsonLines() })`. Spans are still forwarded. Each record
     * carries the attributes `identify` returned and the `resource`, then the batch context and its own
     * properties. The server's attributes come first, so that a formatter's limit on entries cuts the browser's
     * properties and not them, and they win over a browser field of the same name. The counts of what the browser
     * dropped and the relay rejected are written to it as a `warn` record in the category `logkit.relay`.
     * `onLogs` takes precedence when both are given. The browser's text reaches the sink as it was sent: use a
     * formatter that keeps a record to one line, as `jsonLines()` does, and not the default layout or `pretty()`.
     */
    logs?: Sink;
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

/** No collector: a batch of a kind that has neither a callback nor, for records, `logs` is answered 400. */
export interface RelayCallbackOptions extends RelayCommonOptions {
    otlpEndpoint?: undefined;
    /** Attributes the server vouches for, such as `service.name`, set on every record written to `logs`. */
    resource?: Record<string, OtlpAttributeValue>;
}

export type RelayHandlerOptions = RelayForwardOptions | RelayCallbackOptions;

/**
 * A browser record as the `logs` sink gets it. What the server vouches for comes first, so that a formatter that
 * keeps only the first entries, as `jsonLines()` keeps 50, cuts the browser's properties and never these. It is
 * set again last, so that a property or a context field of the same name from the browser does not replace it:
 * such a key keeps its early place and gets the server's value.
 */
function stamped(
    record: WireRecord,
    context: JsonObject,
    attributes: Record<string, OtlpAttributeValue>,
    resource: Record<string, OtlpAttributeValue>,
): LogRecord {
    const { traceId, spanId, ...rest } = record;
    const trace = { ...(traceId === undefined ? {} : { traceId }), ...(spanId === undefined ? {} : { spanId }) };
    const vouched = { ...trace, ...attributes, ...resource };
    return { ...rest, properties: { ...vouched, ...context, ...record.properties, ...vouched } };
}

/** Writes every record, so that one the sink throws on does not take the rest with it, and then throws the first failure. */
function write(sink: Sink, records: readonly LogRecord[]): void {
    const failures: unknown[] = [];
    for (const record of records) {
        try {
            sink(record);
        } catch (error) {
            failures.push(error);
        }
    }
    if (failures.length > 0) throw failures[0];
}

/**
 * Builds the endpoint that receives what `getHttpSink` and `getHttpSpanSink` post, as a web-standard
 * `(request) => Promise<Response>` for a Next.js or TanStack Start route, Hono, Deno, Bun or a worker. One
 * handler takes both kinds of batch at one URL, and a body may hold both: `records` and `spans` side by side,
 * each read when it is there. It answers 405 to anything but `POST`, 415 to a
 * content type other than `application/json` and `text/plain`, what `identify` refuses with (401 by default),
 * 413 to a body over `maxBodyBytes` while it is still arriving, 400 to a body that `parseLogBatch` or
 * `parseSpanBatch` rejects, and 204 to a valid batch. The batch is then delivered without the page waiting for
 * it: mapped with `batchToOtlpLogs` or `batchToOtlpTraces`, with the attributes `identify` returned, and posted
 * to the collector, handed to `onLogs` or `onSpans`, or, for records, written to the `logs` sink.
 */
export function createRelayHandler(options: RelayHandlerOptions): RelayHandler {
    const forward = options.otlpEndpoint === undefined ? undefined : options;
    const { logs } = options;
    const resource = options.resource ?? {};

    return createRelay(options, (body, attributes, request) => {
        const json = parseJson(body);
        const parsed = json?.value;
        const envelope = isObject(parsed) ? parsed : {};
        const hasSpans = envelope.spans !== undefined;
        // A body without spans is read as records, so what is wrong with it is reported as for a log batch.
        const hasRecords = envelope.records !== undefined || !hasSpans;
        const deliveries: (() => void | Promise<void>)[] = [];

        // The counts would otherwise be lost on the way: they travel as one record of the relay's own, to where the
        // browser's records go.
        function reportCounts(kind: string, dropped: number, rejected: number): void {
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
            if (logs !== undefined) {
                const record = { ...notice, properties: { ...resource, ...counts } };
                deliveries.push(() => write(logs, [record]));
            } else if (forward !== undefined) {
                const payload = toOtlpLogs([notice], forward.resource, { attributes: counts });
                deliveries.push(() => postOtlp(forward, "v1/logs", payload));
            }
        }

        if (hasRecords) {
            const result = parseLogBatch(json === undefined ? body : parsed, options.limits?.logs);
            if (!result.ok) return result;
            const { batch, rejected } = result;
            const { onLogs } = options;
            if (onLogs !== undefined) {
                deliveries.push(() => onLogs(batch, { attributes, rejected, request }));
            } else if (logs !== undefined) {
                const records = batch.records.map((record) => stamped(record, batch.context, attributes, resource));
                if (records.length > 0) deliveries.push(() => write(logs, records));
                reportCounts("logs", batch.dropped, rejected);
            } else if (forward === undefined) {
                return fail("invalid_batch", "logs are not accepted here");
            } else {
                const payload = batchToOtlpLogs(batch, { resource: forward.resource, attributes });
                if (batch.records.length > 0) deliveries.push(() => postOtlp(forward, "v1/logs", payload));
                reportCounts("logs", batch.dropped, rejected);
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
                reportCounts("spans", batch.dropped, rejected);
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
