import { afterEach, describe, expect, it, vi } from "vitest";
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

function setVisibility(state: DocumentVisibilityState): void {
    Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
}

afterEach(() => {
    for (const sink of sinks.splice(0)) sink.dispose();
    Reflect.deleteProperty(document, "visibilityState");
    Reflect.deleteProperty(navigator, "sendBeacon");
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
                        level: "warning",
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

        sink(
            logRecord({ message: ["Save failed: ", error], rawMessage: "Save failed: {error}", properties: { error } }),
        );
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
                    element: document.createElement("div"),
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
                            element: "[DIV]",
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

    it("renders a tagged-template record with positional placeholders", async () => {
        const fetch = fetchReturning(204);
        const sink = createSink({ fetch });
        const rawMessage = Object.assign(["Loaded ", " rows"], { raw: ["Loaded ", " rows"] });

        sink(logRecord({ message: ["Loaded ", 3, " rows"], rawMessage, properties: {} }));
        await sink.flush();

        expect(sentBodies(fetch)).toMatchObject([
            { records: [{ template: "Loaded {} rows", message: "Loaded 3 rows" }] },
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

    it("sends queued records with sendBeacon when the page is hidden", () => {
        const fetch = fetchReturning(204);
        const sendBeacon = vi.fn<Navigator["sendBeacon"]>(() => true);
        navigator.sendBeacon = sendBeacon;
        const sink = createSink({ fetch });

        sink(logRecord());
        setVisibility("hidden");

        expect(fetch).not.toHaveBeenCalled();
        expect(sendBeacon).toHaveBeenCalledTimes(1);
        const [url, body] = sendBeacon.mock.calls[0] ?? [];
        expect(url).toBe("/api/logs");
        expect(typeof body === "string" ? JSON.parse(body) : undefined).toMatchObject({
            records: [{ message: "Order 42 is late" }],
        });
    });

    it("sends queued records with sendBeacon on pagehide", () => {
        const sendBeacon = vi.fn<Navigator["sendBeacon"]>(() => true);
        navigator.sendBeacon = sendBeacon;
        const sink = createSink({ fetch: fetchReturning(204) });

        sink(logRecord());
        window.dispatchEvent(new Event("pagehide"));

        expect(sendBeacon).toHaveBeenCalledTimes(1);
    });

    it("keeps records queued when the page becomes visible", () => {
        const sendBeacon = vi.fn<Navigator["sendBeacon"]>(() => true);
        navigator.sendBeacon = sendBeacon;
        const fetch = fetchReturning(204);
        const sink = createSink({ fetch });

        sink(logRecord());
        setVisibility("visible");

        expect(sendBeacon).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });

    it("falls back to a keepalive fetch when the browser refuses the beacon", () => {
        const fetch = fetchReturning(204);
        navigator.sendBeacon = vi.fn<Navigator["sendBeacon"]>(() => false);
        const sink = createSink({ fetch });

        sink(logRecord());
        window.dispatchEvent(new Event("pagehide"));

        expect(fetch).toHaveBeenCalledWith("/api/logs", expect.objectContaining({ keepalive: true }));
    });

    it("uses a keepalive fetch on page hide when custom headers are required", () => {
        const fetch = fetchReturning(204);
        const sendBeacon = vi.fn<Navigator["sendBeacon"]>(() => true);
        navigator.sendBeacon = sendBeacon;
        const sink = createSink({ fetch, headers: () => ({ "X-CSRF-Token": "t" }) });

        sink(logRecord());
        window.dispatchEvent(new Event("pagehide"));

        expect(sendBeacon).not.toHaveBeenCalled();
        expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("X-CSRF-Token")).toBe("t");
    });

    it("stops reacting to page events after dispose", () => {
        const sendBeacon = vi.fn<Navigator["sendBeacon"]>(() => true);
        navigator.sendBeacon = sendBeacon;
        const sink = createSink({ fetch: fetchReturning(204) });

        sink(logRecord());
        sink.dispose();
        window.dispatchEvent(new Event("pagehide"));

        expect(sendBeacon).not.toHaveBeenCalled();
    });
});
