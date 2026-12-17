import {
    createLogger,
    createTelemetry,
    getConsoleSink,
    getHttpSink,
    getMemorySink,
    jsonLines,
    pretty,
} from "@sebesjoberg/logkit";
import type { LogRecord, Logger, Sink, Span, Telemetry, TextFormatter } from "@sebesjoberg/logkit";
import { createLogContext, traceProperties } from "@sebesjoberg/logkit/node";
import type { LogContext } from "@sebesjoberg/logkit/node";
import { getOtlpHttpSink, getOtlpHttpSinks } from "@sebesjoberg/logkit/otlp";
import { batchToOtlpTraces, parseLogBatch, parseSpanBatch } from "@sebesjoberg/logkit/server";
import type { OtlpTracesRequest } from "@sebesjoberg/logkit/server";

const lines: string[] = [];
const lineSink: Sink = (record: LogRecord) => lines.push(record.message);
const plainLine: TextFormatter = (record) => `${record.level} ${record.message}`;

export const requestContext: LogContext = createLogContext();

export const logger = createLogger({
    category: "service",
    context: requestContext.get,
    redact: ["authorization"],
    levels: { "service.orders": "debug" },
    onSinkError: (error: unknown, record: LogRecord) => lines.push(`${record.message}: ${String(error)}`),
    sinks: [
        getConsoleSink(),
        getConsoleSink({
            formatter: jsonLines({ attributes: { "service.name": "service" }, limits: { maxDepth: 4 } }),
        }),
        getConsoleSink({ formatter: pretty({ timestamps: "utc", colors: "auto" }) }),
        getConsoleSink({ formatter: plainLine }),
        getMemorySink(),
        lineSink,
        { sink: getHttpSink({ url: "https://logs.example/api/logs" }), minLevel: "warn" },
        getOtlpHttpSink({ url: "https://collector.example/v1/logs", resource: { "service.name": "service" } }),
    ],
});

class OrderService {
    readonly log: Logger = logger.child(OrderService).with({ tenant: "acme" });
}

export function handle(traceparent: string | string[] | undefined): OrderService {
    return requestContext.run(traceProperties(traceparent), () => new OrderService());
}

const otlp = getOtlpHttpSinks({ url: "https://service.example/otlp", resource: { "service.name": "service" } });

export const telemetry: Telemetry = createTelemetry({
    category: "service",
    context: requestContext.get,
    sinks: [getConsoleSink(), otlp.logs],
    spans: otlp.spans,
    propagateTo: (url) => url.hostname === "api.example",
    spanName: ({ method }) => `${method} api`,
});

export const tracedFetch: typeof fetch = telemetry.fetch;

export async function importRows(rows: readonly string[]): Promise<number> {
    using span: Span = telemetry.startSpan("import rows", { attributes: { "rows.count": rows.length } });
    span.set("rows.first", rows[0] ?? "");
    span.logger.info("Importing {count} rows", { count: rows.length });
    return telemetry.withSpan("save rows", { parent: span }, async (child) => {
        await telemetry.fetch("https://api.example/rows", {
            method: "POST",
            headers: { traceparent: child.traceparent },
        });
        return rows.length;
    });
}

const result = parseLogBatch(process.argv[2] ?? "", { invalidRecords: "drop" });
export const rejected: number = result.ok ? result.rejected : 0;

const spanResult = parseSpanBatch(process.argv[3] ?? "", { invalidRecords: "reject", maxDurationMs: 60_000 });
export const traces: OtlpTracesRequest | undefined = spanResult.ok
    ? batchToOtlpTraces(spanResult.batch, { resource: { "service.name": "service" }, attributes: { tenant: "acme" } })
    : undefined;

export async function shutDown(): Promise<void> {
    await using scoped = createLogger({ sinks: [getMemorySink()] });
    await using scopedTelemetry = createTelemetry({ sinks: [getMemorySink()] });
    scoped.info("Shutting down");
    scopedTelemetry.logger.info("Shutting down");
    await logger.dispose();
}
