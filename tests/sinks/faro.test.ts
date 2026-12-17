import { afterEach, describe, expect, it, vi } from "vitest";
import { getFaroSinks } from "../../src/faro.js";
import type { FaroSinksOptions } from "../../src/faro.js";
import { createLogger } from "../../src/index.js";
import type { CombinedSinks, LogLevel } from "../../src/index.js";
import { fetchReturning, logRecord, sentBodies, spanRecord } from "../helpers.js";

const created: CombinedSinks[] = [];
const url = "https://collector.example/collect";
const traceId = "0af7651916cd43dd8448eb211c80319c";
const spanId = "b7ad6b7169203331";

// With headers the sinks cannot use a beacon, so what dispose sends leaves through fetch in every environment.
function createSinks(options: Partial<FaroSinksOptions> = {}): CombinedSinks {
    const sinks = getFaroSinks({ url, app: { name: "shop" }, headers: () => ({}), ...options });
    created.push(sinks);
    return sinks;
}

afterEach(() => {
    for (const sinks of created.splice(0)) sinks.dispose();
    vi.useRealTimers();
});

describe("Faro sinks", () => {
    it("post logs and traces in one Faro payload, with meta.app", async () => {
        const fetch = fetchReturning(202);
        const sinks = createSinks({
            fetch,
            app: { name: "shop", version: "1.2.3", environment: "production", namespace: "web" },
        });

        sinks.logs(logRecord());
        sinks.spans(spanRecord());
        await sinks.flush();

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ method: "POST", keepalive: true }));
        expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({ "Content-Type": "application/json" });
        expect(sentBodies(fetch)).toEqual([
            {
                meta: { app: { name: "shop", version: "1.2.3", environment: "production", namespace: "web" } },
                logs: [
                    {
                        timestamp: "2023-11-14T22:13:20.000Z",
                        level: "warn",
                        message: "Order 42 is late",
                        context: {
                            orderId: "42",
                            "logkit.category": "app.orders",
                            "log.record.template": "Order {orderId} is late",
                        },
                    },
                ],
                traces: {
                    resourceSpans: [
                        {
                            resource: {
                                attributes: [
                                    { key: "service.name", value: { stringValue: "shop" } },
                                    { key: "service.version", value: { stringValue: "1.2.3" } },
                                    { key: "deployment.environment.name", value: { stringValue: "production" } },
                                    { key: "service.namespace", value: { stringValue: "web" } },
                                ],
                            },
                            scopeSpans: [
                                {
                                    scope: { name: "logkit" },
                                    spans: [
                                        {
                                            traceId,
                                            spanId,
                                            name: "GET",
                                            kind: 3,
                                            startTimeUnixNano: "1700000000000000000",
                                            endTimeUnixNano: "1700000000120500000",
                                            attributes: [
                                                { key: "http.request.method", value: { stringValue: "GET" } },
                                                { key: "http.response.status_code", value: { intValue: "200" } },
                                            ],
                                        },
                                    ],
                                },
                            ],
                        },
                    ],
                },
            },
        ]);
    });

    it("leave out logs or traces when the batch has none", async () => {
        const fetch = fetchReturning(202);
        const sinks = createSinks({ fetch });

        sinks.logs(logRecord());
        await sinks.flush();
        sinks.spans(spanRecord());
        await sinks.flush();

        const [logsOnly, tracesOnly] = sentBodies(fetch);
        expect(Object.keys(Object(logsOnly))).toEqual(["meta", "logs"]);
        expect(Object.keys(Object(tracesOnly))).toEqual(["meta", "traces"]);
    });

    it("map each logkit level to the Faro level of the same name", async () => {
        const fetch = fetchReturning(202);
        const sinks = createSinks({ fetch });
        const levels: LogLevel[] = ["debug", "info", "warn", "error"];

        for (const level of levels) sinks.logs(logRecord({ level }));
        await sinks.flush();

        expect(sentBodies(fetch)).toMatchObject([{ logs: levels.map((level) => ({ level })) }]);
    });

    it("put every property in context as text, and an error's fields one by one", async () => {
        const fetch = fetchReturning(202);
        const sinks = createSinks({ fetch });
        const error = new TypeError("bad input");
        error.stack = "TypeError: bad input\n    at load (app.js:1:1)";

        sinks.logs(
            logRecord({
                level: "error",
                template: "Load failed",
                properties: { error, text: "plain", count: 3, ok: false, nothing: null, tags: ["a"], user: { id: 7 } },
            }),
        );
        await sinks.flush();

        expect(sentBodies(fetch)).toMatchObject([
            {
                logs: [
                    {
                        context: {
                            "error.name": "TypeError",
                            "error.message": "bad input",
                            "error.stack": "TypeError: bad input\n    at load (app.js:1:1)",
                            text: "plain",
                            count: "3",
                            ok: "false",
                            nothing: "null",
                            tags: '["a"]',
                            user: '{"id":7}',
                        },
                    },
                ],
            },
        ]);
    });

    it("keep an error that is not an object as one entry", async () => {
        const fetch = fetchReturning(202);
        const sinks = createSinks({ fetch });

        sinks.logs(logRecord({ properties: { error: "timed out" } }));
        await sinks.flush();

        expect(sentBodies(fetch)).toMatchObject([{ logs: [{ context: { error: "timed out" } }] }]);
    });

    it("carry the trace and span id as trace, not in context", async () => {
        const fetch = fetchReturning(202);
        const sinks = createSinks({ fetch });

        sinks.logs(logRecord({ properties: { traceId, spanId } }));
        sinks.logs(logRecord({ properties: { traceId } }));
        sinks.logs(logRecord({ properties: {} }));
        await sinks.flush();

        const [body] = sentBodies(fetch);
        expect(body).toMatchObject({
            logs: [
                { trace: { trace_id: traceId, span_id: spanId } },
                { trace: { trace_id: traceId, span_id: "" } },
                {},
            ],
        });
        expect(JSON.stringify(body)).not.toContain('"traceId"');
        expect(Object.keys(Object(Object(body).logs[2]))).not.toContain("trace");
    });

    it("add the batch context to every log as text and to every span as attributes", async () => {
        const fetch = fetchReturning(202);
        const sinks = createSinks({ fetch, context: () => ({ page: "/orders", "app.build": 12, orderId: "context" }) });

        sinks.logs(logRecord());
        sinks.spans(spanRecord({ attributes: {} }));
        await sinks.flush();

        expect(sentBodies(fetch)).toMatchObject([
            {
                logs: [{ context: { page: "/orders", "app.build": "12", orderId: "context" } }],
                traces: {
                    resourceSpans: [
                        {
                            scopeSpans: [
                                {
                                    spans: [
                                        {
                                            attributes: [
                                                { key: "page", value: { stringValue: "/orders" } },
                                                { key: "app.build", value: { intValue: "12" } },
                                                { key: "orderId", value: { stringValue: "context" } },
                                            ],
                                        },
                                    ],
                                },
                            ],
                        },
                    ],
                },
            },
        ]);
    });

    it("cut long property values to the limits", async () => {
        const fetch = fetchReturning(202);
        const sinks = createSinks({ fetch, limits: { maxStringLength: 20 } });

        sinks.logs(logRecord({ properties: { long: "x".repeat(100) } }));
        await sinks.flush();

        expect(sentBodies(fetch)).toMatchObject([{ logs: [{ context: { long: "xxxxxx...[truncated]" } }] }]);
    });

    it("report what the shared queue had no room for as a warn log", async () => {
        vi.useFakeTimers({ now: new Date("2026-01-02T03:04:05.678Z"), toFake: ["Date"] });
        const fetch = fetchReturning(202);
        const sinks = createSinks({ fetch, maxQueueSize: 2 });

        sinks.spans(spanRecord({ name: "lost" }));
        sinks.logs(logRecord({ message: "lost" }));
        sinks.logs(logRecord({ message: "kept" }));
        sinks.spans(spanRecord({ name: "kept" }));
        await sinks.flush();

        const [body] = sentBodies(fetch);
        expect(body).toMatchObject({
            logs: [
                { message: "kept" },
                {
                    timestamp: "2026-01-02T03:04:05.678Z",
                    level: "warn",
                    message: "Dropped 2 log records and spans",
                    context: {
                        count: "2",
                        "logkit.category": "logkit",
                        "log.record.template": "Dropped {count} log records and spans",
                    },
                },
            ],
            traces: { resourceSpans: [{ scopeSpans: [{ spans: [{ name: "kept" }] }] }] },
        });
        expect(Object(body).logs).toHaveLength(2);
    });

    it("send the request headers, such as an API key", async () => {
        const fetch = fetchReturning(202);
        const sinks = createSinks({ fetch, headers: () => ({ "x-api-key": "secret" }) });

        sinks.logs(logRecord());
        await sinks.flush();

        expect(fetch.mock.calls[0]?.[1]?.headers).toEqual({
            "Content-Type": "application/json",
            "x-api-key": "secret",
        });
    });

    it("count records and spans together toward a full batch", async () => {
        const fetch = fetchReturning(202);
        const sinks = createSinks({ fetch, maxBatchSize: 2 });

        sinks.logs(logRecord({ message: "one" }));
        sinks.spans(spanRecord({ name: "two" }));
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
        sinks.logs(logRecord({ message: "three" }));
        await sinks.flush();

        expect(sentBodies(fetch)).toMatchObject([
            { logs: [{ message: "one" }], traces: { resourceSpans: [{ scopeSpans: [{ spans: [{ name: "two" }] }] }] } },
            { logs: [{ message: "three" }] },
        ]);
    });

    it("keep sending spans after the logger that owns the log sink is disposed", async () => {
        const fetch = fetchReturning(202);
        const sinks = createSinks({ fetch });
        const logger = createLogger({ sinks: [sinks.logs] });

        logger.warn("before dispose");
        await logger.dispose();
        sinks.logs(logRecord({ message: "after dispose" }));
        sinks.spans(spanRecord({ name: "later" }));
        await sinks.spans.flush();

        expect(sentBodies(fetch)).toMatchObject([
            { logs: [{ message: "before dispose" }] },
            { traces: { resourceSpans: [{ scopeSpans: [{ spans: [{ name: "later" }] }] }] } },
        ]);
        expect(JSON.stringify(sentBodies(fetch))).not.toContain("after dispose");
    });

    it("send what is queued once on dispose, and discard what is written after", async () => {
        const fetch = fetchReturning(202);
        const sinks = createSinks({ fetch });

        sinks.logs(logRecord({ message: "queued" }));
        sinks.spans(spanRecord({ name: "queued" }));
        sinks.dispose();
        sinks.logs(logRecord({ message: "written after" }));
        sinks.spans(spanRecord({ name: "written after" }));
        await sinks.flush();

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(sentBodies(fetch))).not.toContain("written after");
    });
});
