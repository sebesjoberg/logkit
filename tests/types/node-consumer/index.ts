import { createLogger, createTracedFetch, getConsoleSink, getHttpSink, getMemorySink } from "@sebesjoberg/logkit";
import type { LogRecord, Sink } from "@sebesjoberg/logkit";
import { getOtlpHttpSink } from "@sebesjoberg/logkit/otlp";
import { parseLogBatch } from "@sebesjoberg/logkit/server";

const lines: string[] = [];
const lineSink: Sink = (record: LogRecord) => lines.push(record.message);

export const logger = createLogger({
    category: "service",
    sinks: [
        getConsoleSink(),
        getMemorySink(),
        lineSink,
        { sink: getHttpSink({ url: "https://logs.example/api/logs" }), minLevel: "warn" },
        getOtlpHttpSink({ url: "https://collector.example/v1/logs", resource: { "service.name": "service" } }),
    ],
});

export const tracedFetch = createTracedFetch({ logger, propagateTo: (url) => url.hostname === "api.example" });

export const parsed = parseLogBatch(process.argv[2] ?? "");
