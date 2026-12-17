import { toOtlpLogs, toOtlpTraces } from "../otlp/mapping.js";
import type { OtlpAttributeValue, OtlpLogsRequest, OtlpTracesRequest } from "../otlp/mapping.js";
import { isSpanAttributeValue } from "../core/types.js";
import type { SpanAttributeValue, WireBatch, WireSpanBatch } from "../core/types.js";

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
