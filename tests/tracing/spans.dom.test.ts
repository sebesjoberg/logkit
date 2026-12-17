import { afterEach, describe, expect, it, vi } from "vitest";
import { getHttpSpanSink, getMemorySpanSink, parseTraceparent } from "../../src/index.js";
import { createTracedFetch } from "../../src/tracing/traced-fetch.js";
import type { BatchingSink, SpanRecord } from "../../src/index.js";
import { captureLogger, fetchReturning, spanRecord } from "../helpers.js";
import type { FetchMock } from "../helpers.js";

function sentTraceparent(fetch: FetchMock): string | null {
    return new Headers(fetch.mock.calls[0]?.[1]?.headers).get("traceparent");
}

function fetchTaking(milliseconds: number, answer: () => Response): FetchMock {
    return vi.fn<typeof fetch>(async () => {
        vi.advanceTimersByTime(milliseconds);
        return answer();
    });
}

afterEach(() => {
    vi.useRealTimers();
});

describe("client spans of a traced fetch on a page", () => {
    it("writes a span with the span id it sent in traceparent, so the server's span is its child", async () => {
        const fetch = fetchReturning(200);
        const spans = getMemorySpanSink();
        const tracedFetch = createTracedFetch({ fetch, spans });

        await tracedFetch("/api/orders/7");

        const sent = parseTraceparent(sentTraceparent(fetch) ?? "");
        expect(sent).toBeDefined();
        expect(spans.spans).toHaveLength(1);
        expect(spans.spans[0]).toMatchObject({ traceId: sent?.traceId, spanId: sent?.spanId, kind: "client" });
        expect(spans.spans[0]).not.toHaveProperty("parentSpanId");
    });

    it("times the span from the call until the response headers arrive", async () => {
        vi.useFakeTimers({ toFake: ["Date", "performance"], now: 1_700_000_000_000 });
        const spans = getMemorySpanSink();
        const tracedFetch = createTracedFetch({ fetch: fetchTaking(120, () => new Response(null)), spans });

        await tracedFetch("/api/orders");

        expect(spans.spans[0]).toMatchObject({ startTime: 1_700_000_000_000, endTime: 1_700_000_000_120 });
    });

    it("names the span by the method and describes the request with the HTTP attribute names", async () => {
        const spans = getMemorySpanSink();
        const tracedFetch = createTracedFetch({ fetch: fetchReturning(201), spans });

        await tracedFetch("/api/orders", { method: "post" });

        expect(spans.spans[0]).toMatchObject({ name: "POST", status: "unset" });
        expect(spans.spans[0]?.attributes).toEqual({
            "http.request.method": "POST",
            "http.request.method_original": "post",
            "server.address": "app.example",
            "server.port": 443,
            "url.full": "https://app.example/api/orders",
            "http.response.status_code": 201,
        });
    });

    it("never puts the query string, the fragment or credentials in the span", async () => {
        const spans = getMemorySpanSink();
        const tracedFetch = createTracedFetch({ fetch: fetchReturning(500), spans });

        await tracedFetch("https://user:hunter2@app.example/api/orders/7?token=secret&page=2#private");

        expect(spans.spans[0]?.attributes["url.full"]).toBe("https://app.example/api/orders/7");
        expect(JSON.stringify(spans.spans)).not.toMatch(/secret|private|hunter2|page=2/);
    });

    it.each([
        [404, "404"],
        [500, "500"],
        [503, "503"],
    ])("marks a %i answer as an error with the status as error type", async (status, type) => {
        const spans = getMemorySpanSink();
        const tracedFetch = createTracedFetch({ fetch: fetchReturning(status), spans });

        const response = await tracedFetch("/api/orders");

        expect(response.status).toBe(status);
        expect(spans.spans[0]).toMatchObject({
            status: "error",
            attributes: { "http.response.status_code": status, "error.type": type },
        });
    });

    it.each([200, 204, 304])("leaves the status of a %i answer unset, without an error type", async (status) => {
        const spans = getMemorySpanSink();
        const tracedFetch = createTracedFetch({ fetch: fetchReturning(status), spans });

        await tracedFetch("/api/orders");

        expect(spans.spans[0]?.status).toBe("unset");
        expect(spans.spans[0]?.attributes).not.toHaveProperty("error.type");
    });

    it("ends the span as an error when the network fails, and rethrows the same error", async () => {
        vi.useFakeTimers({ toFake: ["Date", "performance"], now: 1_700_000_000_000 });
        const failure = new TypeError("Failed to fetch");
        const fetch = fetchTaking(30, () => {
            throw failure;
        });
        const spans = getMemorySpanSink();
        const tracedFetch = createTracedFetch({ fetch, spans });

        await expect(tracedFetch("/api/orders?q=private")).rejects.toBe(failure);

        expect(spans.spans[0]).toMatchObject({
            status: "error",
            endTime: 1_700_000_000_030,
            attributes: { "error.type": "TypeError", "url.full": "https://app.example/api/orders" },
        });
        expect(spans.spans[0]?.attributes).not.toHaveProperty("http.response.status_code");
    });

    it("ends the span of a request the caller aborted without an error", async () => {
        const controller = new AbortController();
        const fetch = vi.fn<typeof globalThis.fetch>(async () => {
            controller.abort();
            throw new DOMException("aborted", "AbortError");
        });
        const spans = getMemorySpanSink();
        const tracedFetch = createTracedFetch({ fetch, spans });

        await expect(tracedFetch("/api/slow", { signal: controller.signal })).rejects.toThrow("aborted");

        expect(spans.spans).toHaveLength(1);
        expect(spans.spans[0]?.status).toBe("unset");
        expect(spans.spans[0]?.attributes).not.toHaveProperty("error.type");
    });

    it("gives the warning of a failed request the trace id and span id of its span", async () => {
        const { logger, records } = captureLogger();
        const fetch = fetchReturning(503);
        const spans = getMemorySpanSink();
        const tracedFetch = createTracedFetch({ fetch, logger, spans });

        await tracedFetch("/api/orders");
        fetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
        await expect(tracedFetch("/api/orders")).rejects.toThrow("Failed to fetch");

        expect(records).toHaveLength(2);
        expect(records.map((record) => [record.properties.traceId, record.properties.spanId])).toEqual(
            spans.spans.map((span) => [span.traceId, span.spanId]),
        );
    });

    it("writes no span for a request that gets no traceparent", async () => {
        const fetch = fetchReturning(500);
        const spans = getMemorySpanSink();
        const tracedFetch = createTracedFetch({ fetch, spans });

        await tracedFetch("https://cdn.example/data.json");

        expect(fetch.mock.calls[0]?.[1]).toBeUndefined();
        expect(spans.spans).toEqual([]);
    });

    it("uses the name the spanName option returns, and the method when it returns nothing or throws", async () => {
        const spans = getMemorySpanSink();
        const tracedFetch = createTracedFetch({
            fetch: fetchReturning(200),
            spans,
            spanName: ({ method, url }) => {
                if (url.pathname === "/api/broken") throw new Error("no name");
                return url.pathname.startsWith("/api/orders/") ? `${method} /api/orders/{id}` : undefined;
            },
        });

        await tracedFetch("/api/orders/7?expand=lines");
        await tracedFetch("/api/customers", { method: "DELETE" });
        await tracedFetch("/api/broken");

        expect(spans.spans.map((span) => span.name)).toEqual(["GET /api/orders/{id}", "DELETE", "GET"]);
    });

    it("reports a method the conventions do not know as _OTHER and names the span HTTP", async () => {
        const spans = getMemorySpanSink();
        const tracedFetch = createTracedFetch({ fetch: fetchReturning(200), spans });

        await tracedFetch("/api/orders", { method: "PURGE" });

        expect(spans.spans[0]).toMatchObject({
            name: "HTTP",
            attributes: { "http.request.method": "_OTHER", "http.request.method_original": "PURGE" },
        });
    });

    it("makes the request a child span of the traceparent the caller set", async () => {
        const fetch = fetchReturning(200);
        const spans = getMemorySpanSink();
        const tracedFetch = createTracedFetch({ fetch, spans });
        const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

        await tracedFetch("/api/orders", { headers: { traceparent } });

        const sent = parseTraceparent(sentTraceparent(fetch) ?? "");
        expect(sent?.traceId).toBe("0af7651916cd43dd8448eb211c80319c");
        expect(sent?.spanId).not.toBe("b7ad6b7169203331");
        expect(spans.spans[0]).toMatchObject({
            traceId: "0af7651916cd43dd8448eb211c80319c",
            spanId: sent?.spanId,
            parentSpanId: "b7ad6b7169203331",
        });
    });

    it("sends a traceparent the caller marked as not sampled on unchanged, and writes no span", async () => {
        const fetch = fetchReturning(200);
        const spans = getMemorySpanSink();
        const tracedFetch = createTracedFetch({ fetch, spans });
        const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00";

        await tracedFetch("/api/orders", { headers: { traceparent } });

        expect(sentTraceparent(fetch)).toBe(traceparent);
        expect(spans.spans).toEqual([]);
    });

    it.each(["", "  \n\t"])("names the span by the method when spanName returns %j", async (name) => {
        const spans = getMemorySpanSink();
        const tracedFetch = createTracedFetch({ fetch: fetchReturning(200), spans, spanName: () => name });

        await tracedFetch("/api/orders", { method: "PUT" });

        expect(spans.spans[0]?.name).toBe("PUT");
    });

    it("contains the rejection of a span sink that is an async function", async () => {
        const handlers: unknown[] = [];
        const tracedFetch = createTracedFetch({
            fetch: fetchReturning(200),
            spans: () => {
                const rejection = Promise.reject(new Error("sink is broken"));
                const attach = rejection.catch.bind(rejection);
                rejection.catch = (handler) => {
                    handlers.push(handler);
                    return attach(handler);
                };
                return rejection;
            },
        });

        await expect(tracedFetch("/api/orders")).resolves.toMatchObject({ status: 200 });

        expect(handlers).toHaveLength(1);
    });

    it("records no status code and no error for an opaque response, whose status is 0", async () => {
        const opaque = new Response(null);
        Object.defineProperty(opaque, "status", { value: 0 });
        Object.defineProperty(opaque, "type", { value: "opaque" });
        const spans = getMemorySpanSink();
        const tracedFetch = createTracedFetch({ fetch: vi.fn<typeof fetch>(async () => opaque), spans });

        const response = await tracedFetch("/api/pixel", { mode: "no-cors" });

        expect(response.status).toBe(0);
        expect(spans.spans[0]?.status).toBe("unset");
        expect(spans.spans[0]?.attributes).not.toHaveProperty("http.response.status_code");
        expect(spans.spans[0]?.attributes).not.toHaveProperty("error.type");
    });

    it("returns the response when the span sink throws", async () => {
        const tracedFetch = createTracedFetch({
            fetch: fetchReturning(200),
            spans: () => {
                throw new Error("sink is broken");
            },
        });

        await expect(tracedFetch("/api/orders")).resolves.toMatchObject({ status: 200 });
    });
});

describe("traced fetch without a span sink", () => {
    it("sends the caller's traceparent unchanged and does not read the clock a span would need", async () => {
        const fetch = fetchReturning(200);
        const now = vi.spyOn(Date, "now");
        const tracedFetch = createTracedFetch({ fetch });
        const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

        await tracedFetch("/api/orders", { headers: { traceparent } });

        expect(sentTraceparent(fetch)).toBe(traceparent);
        expect(now).not.toHaveBeenCalled();
    });
});

describe("HTTP span sink on a page", () => {
    const sinks: BatchingSink<SpanRecord>[] = [];

    afterEach(() => {
        for (const sink of sinks.splice(0)) sink.dispose();
        Reflect.deleteProperty(document, "visibilityState");
        Reflect.deleteProperty(navigator, "sendBeacon");
    });

    it("sends queued spans with sendBeacon when the page is hidden", () => {
        const fetch = fetchReturning(204);
        const sendBeacon = vi.fn<Navigator["sendBeacon"]>(() => true);
        navigator.sendBeacon = sendBeacon;
        const sink = getHttpSpanSink({ url: "/api/spans", fetch });
        sinks.push(sink);

        sink(spanRecord());
        Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));

        expect(fetch).not.toHaveBeenCalled();
        const [url, body] = sendBeacon.mock.calls[0] ?? [];
        expect(url).toBe("/api/spans");
        expect(typeof body === "string" ? JSON.parse(body) : undefined).toMatchObject({
            spans: [{ spanId: "b7ad6b7169203331" }],
        });
    });

    it("sends its queue once when it is disposed, and stops listening for page events", () => {
        const sendBeacon = vi.fn<Navigator["sendBeacon"]>(() => true);
        navigator.sendBeacon = sendBeacon;
        const sink = getHttpSpanSink({ url: "/api/spans", fetch: fetchReturning(204) });

        sink(spanRecord());
        sink.dispose();
        sink(spanRecord());
        window.dispatchEvent(new Event("pagehide"));

        expect(sendBeacon).toHaveBeenCalledTimes(1);
    });
});
