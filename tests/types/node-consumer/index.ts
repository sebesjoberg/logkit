import { createLogger, createTracedFetch, getConsoleSink, getHttpSink, getMemorySink } from "@sebesjoberg/logkit";
import type { LogRecord, Logger, Sink } from "@sebesjoberg/logkit";
import { createLogContext, traceProperties } from "@sebesjoberg/logkit/node";
import type { LogContext } from "@sebesjoberg/logkit/node";
import { getOtlpHttpSink } from "@sebesjoberg/logkit/otlp";
import { parseLogBatch } from "@sebesjoberg/logkit/server";

const lines: string[] = [];
const lineSink: Sink = (record: LogRecord) => lines.push(record.message);

export const requestContext: LogContext = createLogContext();

export const logger = createLogger({
    category: "service",
    context: requestContext.get,
    redact: ["authorization"],
    levels: { "service.orders": "debug" },
    onSinkError: (error: unknown, record: LogRecord) => lines.push(`${record.message}: ${String(error)}`),
    sinks: [
        getConsoleSink(),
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

export const tracedFetch = createTracedFetch({ logger, propagateTo: (url) => url.hostname === "api.example" });

const result = parseLogBatch(process.argv[2] ?? "", { invalidRecords: "drop" });
export const rejected: number = result.ok ? result.rejected : 0;

export async function shutDown(): Promise<void> {
    await using scoped = createLogger({ sinks: [getMemorySink()] });
    scoped.info("Shutting down");
    await logger.dispose();
}
