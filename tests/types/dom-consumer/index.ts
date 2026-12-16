import {
    createLogger,
    createTelemetry,
    getConsoleSink,
    getHttpSink,
    getHttpSinks,
    getHttpSpanSink,
} from "@sebesjoberg/logkit";
import type { BatchingSink, CombinedSinks, SpanRecord, SpanSink } from "@sebesjoberg/logkit";
import { getFaroSinks } from "@sebesjoberg/logkit/faro";
import type { FaroSinksOptions } from "@sebesjoberg/logkit/faro";
import { getOtlpHttpSink, getOtlpHttpSpanSink } from "@sebesjoberg/logkit/otlp";

const faroOptions: FaroSinksOptions = {
    url: "https://faro.example/collect",
    app: { name: "app", version: "1.2.3", environment: "production" },
    headers: () => ({ "x-api-key": "key" }),
    context: () => ({ page: location.pathname }),
};
export const faro: CombinedSinks = getFaroSinks(faroOptions);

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

const spanSinks: BatchingSink<SpanRecord>[] = [
    getHttpSpanSink({ url: "/api/spans", context: () => ({ page: location.pathname }) }),
    getOtlpHttpSpanSink({ url: "https://collector.example/v1/traces", resource: { "service.name": "app" } }),
];
const spans: SpanSink = (span) => spanSinks.forEach((sink) => sink(span));

export const telemetry = createTelemetry({
    category: "app",
    sinks: [getConsoleSink()],
    spans,
    spanName: ({ method, url }) => (url.pathname.startsWith("/api/orders/") ? `${method} /api/orders/{id}` : undefined),
});

export function loadOrder(id: number): Promise<Response> {
    return telemetry.withSpan("load order", { attributes: { "order.id": id } }, (span) =>
        telemetry.fetch(`/api/orders/${id}`, { headers: { traceparent: span.traceparent } }),
    );
}

const relay = getHttpSinks({ url: "/api/logkit" });
export const { logger: relayed, fetch: relayedFetch } = createTelemetry({ sinks: [relay.logs], spans: relay.spans });

export function priceCart(items: number): number {
    const span = telemetry.startSpan("price cart");
    try {
        span.set("cart.items", items);
        return items * 10;
    } catch (error) {
        span.fail(error);
        throw error;
    } finally {
        span.end();
    }
}

export const orders = logger.child("orders").with({ tenant: "acme" });

export async function leave(): Promise<void> {
    await Promise.all(spanSinks.map((sink) => sink.flush()));
    spanSinks.forEach((sink) => sink.dispose());
    await telemetry.dispose();
    return logger.dispose();
}
