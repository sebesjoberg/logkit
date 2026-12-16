import { createLogger, createTracedFetch, getConsoleSink, getHttpSink } from "@sebesjoberg/logkit";
import { getOtlpHttpSink } from "@sebesjoberg/logkit/otlp";

export const logger = createLogger({
    category: "app",
    sinks: [
        getConsoleSink(),
        { sink: getHttpSink({ url: "/api/logs", context: () => ({ page: location.pathname }) }), minLevel: "warn" },
        getOtlpHttpSink({ url: "https://collector.example/v1/logs", resource: { "service.name": "app" } }),
    ],
});

export const tracedFetch = createTracedFetch({ logger: logger.child("fetch") });
