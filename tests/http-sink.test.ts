import { afterEach, describe, expect, it } from "vitest";
import { getHttpSink } from "../src/index.js";
import type { BatchingSink } from "../src/index.js";
import { fetchReturning, logRecord, sentBodies } from "./helpers.js";

const sinks: BatchingSink[] = [];

function createSink(options: Partial<Parameters<typeof getHttpSink>[0]> = {}): BatchingSink {
    const sink = getHttpSink({ url: "/api/logs", ...options });
    sinks.push(sink);
    return sink;
}

function onSave(): void {}

afterEach(() => {
    for (const sink of sinks.splice(0)) sink.dispose();
});

describe("http sink", () => {
    it("posts a record as JSON with its template, rendered message, properties and batch context", async () => {
        const fetch = fetchReturning(204);
        const sink = createSink({ fetch, context: () => ({ release: "1.2.3" }) });

        sink(logRecord());
        await sink.flush();

        expect(fetch).toHaveBeenCalledWith(
            "/api/logs",
            expect.objectContaining({
                method: "POST",
                keepalive: true,
                headers: { "Content-Type": "application/json" },
            }),
        );
        expect(sentBodies(fetch)).toEqual([
            {
                context: { release: "1.2.3" },
                dropped: 0,
                records: [
                    {
                        timestamp: 1_700_000_000_000,
                        level: "warn",
                        category: ["app", "orders"],
                        template: "Order {orderId} is late",
                        message: "Order 42 is late",
                        properties: { orderId: 42 },
                    },
                ],
            },
        ]);
    });

    it("evaluates the headers callback for every request", async () => {
        const fetch = fetchReturning(204);
        let token = 0;
        const sink = createSink({ fetch, headers: () => ({ "X-CSRF-Token": `token-${++token}` }) });

        sink(logRecord());
        await sink.flush();
        sink(logRecord());
        await sink.flush();

        const tokens = fetch.mock.calls.map((call) => new Headers(call[1]?.headers).get("X-CSRF-Token"));
        expect(tokens).toEqual(["token-1", "token-2"]);
    });

    it("serializes an Error with its name, message, stack and cause", async () => {
        const fetch = fetchReturning(204);
        const sink = createSink({ fetch });
        const error = new TypeError("save failed", { cause: new Error("connection reset") });

        sink(logRecord({ template: "Save failed: {error}", properties: { error } }));
        await sink.flush();

        expect(sentBodies(fetch)).toMatchObject([
            {
                records: [
                    {
                        message: "Save failed: TypeError: save failed",
                        properties: {
                            error: {
                                name: "TypeError",
                                message: "save failed",
                                stack: expect.stringContaining("save failed"),
                                cause: { name: "Error", message: "connection reset" },
                            },
                        },
                    },
                ],
            },
        ]);
    });

    it("replaces cycles and values JSON cannot carry instead of failing", async () => {
        const fetch = fetchReturning(204);
        const sink = createSink({ fetch, limits: { maxStringLength: 10, maxDepth: 3 } });
        const order: Record<string, unknown> = { id: 7 };
        order.self = order;

        sink(
            logRecord({
                properties: {
                    order,
                    big: 10n,
                    callback: onSave,
                    missing: undefined,
                    ratio: Number.NaN,
                    when: new Date(0),
                    ids: new Set([1, 2]),
                    long: "abcdefghijklmnop",
                    deep: { a: { b: { c: 1 } } },
                },
            }),
        );
        await sink.flush();

        expect(sentBodies(fetch)).toMatchObject([
            {
                records: [
                    {
                        properties: {
                            order: { id: 7, self: "[Circular]" },
                            big: "10",
                            callback: "[Function onSave]",
                            ratio: "NaN",
                            when: "1970-01-01T00:00:00.000Z",
                            ids: [1, 2],
                            long: "abcdefghij...[truncated]",
                            deep: { a: { b: "[Truncated]" } },
                        },
                    },
                ],
            },
        ]);
    });

    it("lifts a valid trace id and span id out of the properties", async () => {
        const fetch = fetchReturning(204);
        const sink = createSink({ fetch });
        const traceId = "0af7651916cd43dd8448eb211c80319c";
        const spanId = "b7ad6b7169203331";

        sink(logRecord({ properties: { traceId, spanId, status: 500 } }));
        sink(logRecord({ properties: { traceId: "not-a-trace-id" } }));
        await sink.flush();

        expect(sentBodies(fetch)).toMatchObject([
            {
                records: [
                    { traceId, spanId, properties: { status: 500 } },
                    { properties: { traceId: "not-a-trace-id" } },
                ],
            },
        ]);
    });

    it("does not throw into the caller when a record cannot be read or the backend is down", async () => {
        const fetch = fetchReturning(204);
        fetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
        const sink = createSink({ fetch, maxAttempts: 1 });
        const hostile = new Proxy(
            {},
            {
                ownKeys: () => {
                    throw new Error("no keys for you");
                },
            },
        );

        expect(() => sink(logRecord({ properties: hostile }))).not.toThrow();
        sink(logRecord());
        await expect(sink.flush()).resolves.toBeUndefined();
    });
});
