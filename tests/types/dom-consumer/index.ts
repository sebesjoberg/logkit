import { createLogger, createTracedFetch, getConsoleSink, getHttpSink } from "@sebesjoberg/logkit";
import { getOtlpHttpSink } from "@sebesjoberg/logkit/otlp";

export const logger = createLogger({
    category: "app",
    redact: ["password"],
    levels: { "app.fetch": "warn" },
    context: () => ({ page: location.pathname }),
    sinks: [
        getConsoleSink(),
        { sink: getHttpSink({ url: "/api/logs", context: () => ({ page: location.pathname }) }), minLevel: "warn" },
        getOtlpHttpSink({ url: "https://collector.example/v1/logs", resource: { "service.name": "app" } }),
    ],
});

export const tracedFetch = createTracedFetch({ logger: logger.child("fetch") });

export const orders = logger.child("orders").with({ tenant: "acme" });

export function leave(): Promise<void> {
    return logger.dispose();
}
