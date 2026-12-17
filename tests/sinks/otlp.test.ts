import { afterEach, describe, expect, it } from "vitest";
import type { BatchingSink, CombinedSinks } from "../../src/index.js";
import { getOtlpHttpSink, getOtlpHttpSinks, getOtlpHttpSpanSink, toOtlpLogs, toOtlpTraces } from "../../src/otlp.js";
import type { WireRecord } from "../../src/core/types.js";
import { fetchReturning, logRecord, sentBodies, spanRecord } from "../helpers.js";

function wireRecord(overrides: Partial<WireRecord> = {}): WireRecord {
    return {
        timestamp: 1_700_000_000_123,
        level: "warn",
        category: ["app", "orders"],
        template: "Order {orderId} is late",
        message: "Order 42 is late",
        properties: { orderId: 42 },
        ...overrides,
    };
}

const templateAttribute = { key: "log.record.template", value: { stringValue: "Order {orderId} is late" } };

describe("OTLP mapping", () => {
    it("maps a record to a log record under its resource and a scope named after the category", () => {
        const traceId = "0af7651916cd43dd8448eb211c80319c";
        const spanId = "b7ad6b7169203331";

        const request = toOtlpLogs([wireRecord({ traceId, spanId })], {
            "service.name": "shop-web",
            "service.build": 7,
        });

        expect(request).toEqual({
            resourceLogs: [
                {
                    resource: {
                        attributes: [
                            { key: "service.name", value: { stringValue: "shop-web" } },
                            { key: "service.build", value: { intValue: "7" } },
                        ],
                    },
                    scopeLogs: [
                        {
                            scope: { name: "app.orders" },
                            logRecords: [
                                {
                                    timeUnixNano: "1700000000123000000",
                                    severityNumber: 13,
                                    severityText: "WARN",
                                    body: { stringValue: "Order 42 is late" },
                                    attributes: [{ key: "orderId", value: { intValue: "42" } }, templateAttribute],
                                    traceId,
                                    spanId,
                                },
                            ],
                        },
                    ],
                },
            ],
        });
    });

    it("maps each level to its OTLP severity", () => {
        const levels = ["debug", "info", "warn", "error"] as const;

        const request = toOtlpLogs(
            levels.map((level) => wireRecord({ level })),
            {},
        );

        const severities = request.resourceLogs[0]?.scopeLogs[0]?.logRecords.map((record) => [
            record.severityNumber,
            record.severityText,
        ]);
        expect(severities).toEqual([
            [5, "DEBUG"],
            [9, "INFO"],
            [13, "WARN"],
            [17, "ERROR"],
        ]);
    });

    it("types attribute values as OTLP AnyValues, including nested ones", () => {
        const properties = {
            name: "pump",
            ratio: 0.5,
            active: true,
            nothing: null,
            tags: ["a", 1],
            error: { name: "Error", message: "boom" },
        };

        const request = toOtlpLogs([wireRecord({ properties })], {});

        expect(request.resourceLogs[0]?.scopeLogs[0]?.logRecords[0]?.attributes).toEqual([
            { key: "name", value: { stringValue: "pump" } },
            { key: "ratio", value: { doubleValue: 0.5 } },
            { key: "active", value: { boolValue: true } },
            { key: "nothing", value: {} },
            { key: "tags", value: { arrayValue: { values: [{ stringValue: "a" }, { intValue: "1" }] } } },
            {
                key: "error",
                value: {
                    kvlistValue: {
                        values: [
                            { key: "name", value: { stringValue: "Error" } },
                            { key: "message", value: { stringValue: "boom" } },
                        ],
                    },
                },
            },
            templateAttribute,
        ]);
    });

    it("groups records into one scope per category", () => {
        const request = toOtlpLogs(
            [wireRecord(), wireRecord({ category: ["fetch"] }), wireRecord({ message: "second" })],
            {},
        );

        const scopes = request.resourceLogs[0]?.scopeLogs.map((scope) => [scope.scope.name, scope.logRecords.length]);
        expect(scopes).toEqual([
            ["app.orders", 2],
            ["fetch", 1],
        ]);
    });

    it("lets stamped attributes win over a property of the same name", () => {
        const record = wireRecord({ properties: { tenant: "forged", orderId: 1 } });

        const request = toOtlpLogs([record], {}, { attributes: { tenant: "acme" } });

        expect(request.resourceLogs[0]?.scopeLogs[0]?.logRecords[0]?.attributes).toEqual([
            { key: "tenant", value: { stringValue: "acme" } },
            { key: "orderId", value: { intValue: "1" } },
            templateAttribute,
        ]);
    });
});

describe("OTLP sink", () => {
    const sinks: BatchingSink[] = [];

    afterEach(() => {
        for (const sink of sinks.splice(0)) sink.dispose();
    });

    it("posts records to the collector as an OTLP logs request with context attributes", async () => {
        const fetch = fetchReturning(200);
        const sink = getOtlpHttpSink({
            url: "https://collector.example/v1/logs",
            resource: { "service.name": "shop-web" },
            context: () => ({ release: "1.2.3" }),
            fetch,
        });
        sinks.push(sink);

        sink(logRecord());
        await sink.flush();

        expect(fetch.mock.calls[0]?.[0]).toBe("https://collector.example/v1/logs");
        expect(sentBodies(fetch)).toMatchObject([
            {
                resourceLogs: [
                    {
                        resource: { attributes: [{ key: "service.name", value: { stringValue: "shop-web" } }] },
                        scopeLogs: [
                            {
                                scope: { name: "app.orders" },
                                logRecords: [
                                    {
                                        timeUnixNano: "1700000000000000000",
                                        body: { stringValue: "Order 42 is late" },
                                        attributes: expect.arrayContaining([
                                            { key: "release", value: { stringValue: "1.2.3" } },
                                        ]),
                                    },
                                ],
                            },
                        ],
                    },
                ],
            },
        ]);
    });

    it("reports discarded records as a warning record in the next request", async () => {
        const fetch = fetchReturning(200);
        const sink = getOtlpHttpSink({ url: "/v1/logs", resource: {}, maxQueueSize: 1, fetch });
        sinks.push(sink);

        sink(logRecord());
        sink(logRecord());
        await sink.flush();

        expect(sentBodies(fetch)).toMatchObject([
            {
                resourceLogs: [
                    {
                        scopeLogs: [
                            { scope: { name: "app.orders" } },
                            {
                                scope: { name: "logkit" },
                                logRecords: [{ severityText: "WARN", body: { stringValue: "Dropped 1 log records" } }],
                            },
                        ],
                    },
                ],
            },
        ]);
    });
});

describe("OTLP trace mapping", () => {
    it("maps a span to the OTLP JSON shape: hex ids, nanosecond strings and enum numbers", () => {
        const span = spanRecord({
            parentSpanId: "00f067aa0ba902b7",
            name: "GET /api/orders/{id}",
            status: "error",
            attributes: { "http.request.method": "GET", "http.response.status_code": 503, "error.type": "503" },
        });

        const request = toOtlpTraces([span], { "service.name": "shop-web" });

        expect(request).toEqual({
            resourceSpans: [
                {
                    resource: { attributes: [{ key: "service.name", value: { stringValue: "shop-web" } }] },
                    scopeSpans: [
                        {
                            scope: { name: "logkit" },
                            spans: [
                                {
                                    traceId: "0af7651916cd43dd8448eb211c80319c",
                                    spanId: "b7ad6b7169203331",
                                    parentSpanId: "00f067aa0ba902b7",
                                    name: "GET /api/orders/{id}",
                                    kind: 3,
                                    startTimeUnixNano: "1700000000000000000",
                                    endTimeUnixNano: "1700000000120500000",
                                    attributes: [
                                        { key: "http.request.method", value: { stringValue: "GET" } },
                                        { key: "http.response.status_code", value: { intValue: "503" } },
                                        { key: "error.type", value: { stringValue: "503" } },
                                    ],
                                    status: { code: 2 },
                                },
                            ],
                        },
                    ],
                },
            ],
        });
    });

    it("maps each kind and status to its OTLP number, and leaves an unset status and a missing parent out", () => {
        const request = toOtlpTraces(
            [
                spanRecord({ kind: "internal", status: "ok" }),
                spanRecord({ kind: "client", status: "error" }),
                spanRecord({ kind: "client", status: "unset" }),
            ],
            {},
        );

        const spans = request.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
        expect(spans.map((span) => [span.kind, span.status])).toEqual([
            [1, { code: 1 }],
            [3, { code: 2 }],
            [3, undefined],
        ]);
        expect(spans[2]).not.toHaveProperty("status");
        expect(spans[2]).not.toHaveProperty("parentSpanId");
    });

    it("keeps the fraction of a millisecond in the nanosecond time, without carrying into the next millisecond", () => {
        const request = toOtlpTraces(
            [
                spanRecord({ startTime: 1_700_000_000_000.25, endTime: 1_700_000_000_001.75 }),
                spanRecord({ startTime: 5.999_999_9 }),
            ],
            {},
        );

        expect(request.resourceSpans[0]?.scopeSpans[0]?.spans).toMatchObject([
            { startTimeUnixNano: "1700000000000250000", endTimeUnixNano: "1700000000001750000" },
            { startTimeUnixNano: "5999999" },
        ]);
    });

    it("lets stamped attributes win over a span attribute of the same name", () => {
        const span = spanRecord({ attributes: { tenant: "forged", "http.request.method": "GET" } });

        const request = toOtlpTraces([span], {}, { attributes: { tenant: "acme" } });

        expect(request.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes).toEqual([
            { key: "tenant", value: { stringValue: "acme" } },
            { key: "http.request.method", value: { stringValue: "GET" } },
        ]);
    });

    it("writes a time before 1970 or one that is not a number as 0, and caps one beyond the last date", () => {
        const spans = [
            spanRecord({ startTime: -1.5, endTime: Number.NaN }),
            spanRecord({ startTime: Number.NEGATIVE_INFINITY, endTime: 1e300 }),
        ];

        const request = toOtlpTraces(spans, {});
        const logs = toOtlpLogs([wireRecord({ timestamp: -1.5 })], {});

        expect(request.resourceSpans[0]?.scopeSpans[0]?.spans).toMatchObject([
            { startTimeUnixNano: "0", endTimeUnixNano: "0" },
            { startTimeUnixNano: "0", endTimeUnixNano: "8640000000000000000000" },
        ]);
        expect(logs.resourceLogs[0]?.scopeLogs[0]?.logRecords[0]?.timeUnixNano).toBe("0");
    });
});

describe("OTLP span sink", () => {
    it("posts spans to the collector as an OTLP traces request with context attributes", async () => {
        const fetch = fetchReturning(200);
        const sink = getOtlpHttpSpanSink({
            url: "https://collector.example/v1/traces",
            resource: { "service.name": "shop-web" },
            context: () => ({ release: "1.2.3" }),
            maxBatchSize: 2,
            fetch,
        });

        sink(spanRecord({ name: "one" }));
        sink(spanRecord({ name: "two" }));
        sink(spanRecord({ name: "three" }));
        await sink.flush();
        sink.dispose();

        expect(fetch.mock.calls[0]?.[0]).toBe("https://collector.example/v1/traces");
        expect(sentBodies(fetch)).toMatchObject([
            {
                resourceSpans: [
                    {
                        resource: { attributes: [{ key: "service.name", value: { stringValue: "shop-web" } }] },
                        scopeSpans: [
                            {
                                spans: [
                                    {
                                        name: "one",
                                        traceId: "0af7651916cd43dd8448eb211c80319c",
                                        kind: 3,
                                        attributes: expect.arrayContaining([
                                            { key: "release", value: { stringValue: "1.2.3" } },
                                        ]),
                                    },
                                    { name: "two" },
                                ],
                            },
                        ],
                    },
                ],
            },
            { resourceSpans: [{ scopeSpans: [{ spans: [{ name: "three" }] }] }] },
        ]);
    });
});

describe("combined OTLP sinks", () => {
    const pairs: CombinedSinks[] = [];

    afterEach(() => {
        for (const pair of pairs.splice(0)) pair.dispose();
    });

    function createPair(options: Partial<Parameters<typeof getOtlpHttpSinks>[0]> = {}): CombinedSinks {
        const pair = getOtlpHttpSinks({ url: "/otlp", resource: { "service.name": "shop-browser" }, ...options });
        pairs.push(pair);
        return pair;
    }

    it("post records and spans as resourceLogs and resourceSpans in one body to one URL", async () => {
        const fetch = fetchReturning(204);
        const pair = createPair({ fetch, context: () => ({ release: "1.2.3" }) });

        pair.logs(logRecord());
        pair.spans(spanRecord());
        await pair.flush();

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch.mock.calls[0]?.[0]).toBe("/otlp");
        const release = { key: "release", value: { stringValue: "1.2.3" } };
        const resource = { attributes: [{ key: "service.name", value: { stringValue: "shop-browser" } }] };
        expect(sentBodies(fetch)).toMatchObject([
            {
                resourceLogs: [
                    {
                        resource,
                        scopeLogs: [
                            {
                                scope: { name: "app.orders" },
                                logRecords: [
                                    {
                                        body: { stringValue: "Order 42 is late" },
                                        attributes: expect.arrayContaining([release]),
                                    },
                                ],
                            },
                        ],
                    },
                ],
                resourceSpans: [
                    {
                        resource,
                        scopeSpans: [{ spans: [{ name: "GET", attributes: expect.arrayContaining([release]) }] }],
                    },
                ],
            },
        ]);
    });

    it("leave out the part of a kind the batch has none of", async () => {
        const fetch = fetchReturning(204);
        const pair = createPair({ fetch });

        pair.logs(logRecord());
        await pair.flush();
        pair.spans(spanRecord());
        await pair.flush();

        const [logsOnly, spansOnly] = sentBodies(fetch);
        expect(Object.keys(Object(logsOnly))).toEqual(["resourceLogs"]);
        expect(Object.keys(Object(spansOnly))).toEqual(["resourceSpans"]);
    });

    it("report what the shared queue had no room for, of either kind, as one warning record", async () => {
        const fetch = fetchReturning(204);
        const pair = createPair({ fetch, maxQueueSize: 1 });

        pair.spans(spanRecord({ name: "lost" }));
        pair.logs(logRecord({ message: "lost" }));
        pair.spans(spanRecord({ name: "kept" }));
        await pair.flush();

        expect(sentBodies(fetch)).toMatchObject([
            {
                resourceLogs: [
                    {
                        scopeLogs: [
                            {
                                scope: { name: "logkit" },
                                logRecords: [
                                    { severityText: "WARN", body: { stringValue: "Dropped 2 log records and spans" } },
                                ],
                            },
                        ],
                    },
                ],
                resourceSpans: [{ scopeSpans: [{ spans: [{ name: "kept" }] }] }],
            },
        ]);
    });
});
