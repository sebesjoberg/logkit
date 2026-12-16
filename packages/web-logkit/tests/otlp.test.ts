import { afterEach, describe, expect, it } from "vitest";
import type { BatchingSink } from "../src/index.js";
import { getOtlpHttpSink, toOtlpLogs } from "../src/otlp.js";
import type { WireRecord } from "../src/types.js";
import { fetchReturning, logRecord, sentBodies } from "./helpers.js";

function wireRecord(overrides: Partial<WireRecord> = {}): WireRecord {
    return {
        timestamp: 1_700_000_000_123,
        level: "warning",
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
        const levels = ["trace", "debug", "info", "warning", "error", "fatal"] as const;

        const request = toOtlpLogs(
            levels.map((level) => wireRecord({ level })),
            {},
        );

        const severities = request.resourceLogs[0]?.scopeLogs[0]?.logRecords.map((record) => [
            record.severityNumber,
            record.severityText,
        ]);
        expect(severities).toEqual([
            [1, "TRACE"],
            [5, "DEBUG"],
            [9, "INFO"],
            [13, "WARN"],
            [17, "ERROR"],
            [21, "FATAL"],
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

    it("posts LogTape records to the collector as an OTLP logs request with context attributes", async () => {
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
                                scope: { name: "web-logkit" },
                                logRecords: [{ severityText: "WARN", body: { stringValue: "Dropped 1 log records" } }],
                            },
                        ],
                    },
                ],
            },
        ]);
    });
});
