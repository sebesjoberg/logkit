import { afterEach, describe, expect, it, vi } from "vitest";
import {
    createBatchingSink,
    createTracedFetch,
    getHttpSpanSink,
    getMemorySpanSink,
    parseTraceparent,
    withSpan,
} from "../src/index.js";
import type { BatchingSink, SpanRecord } from "../src/index.js";
import { fetchReturning, sentBodies, spanRecord } from "./helpers.js";

const sinks: BatchingSink<SpanRecord>[] = [];

function createSink(options: Partial<Parameters<typeof getHttpSpanSink>[0]> = {}): BatchingSink<SpanRecord> {
    const sink = getHttpSpanSink({ url: "/api/spans", ...options });
    sinks.push(sink);
    return sink;
}

afterEach(() => {
    for (const sink of sinks.splice(0)) sink.dispose();
    vi.useRealTimers();
});

describe("client spans with a propagation rule", () => {
    it("writes a span for a matching absolute URL, with its port, and none for other URLs", async () => {
        const fetch = fetchReturning(200);
        const spans = getMemorySpanSink();
        const tracedFetch = createTracedFetch({ fetch, spans, propagateTo: (url) => url.hostname === "api.example" });

        await tracedFetch("http://api.example:8080/v1/orders/7?token=secret");
        await tracedFetch("https://cdn.example/data.json");

        const sent = parseTraceparent(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("traceparent") ?? "");
        expect(spans.spans).toEqual([
            {
                traceId: sent?.traceId,
                spanId: sent?.spanId,
                name: "GET",
                kind: "client",
                startTime: expect.any(Number),
                endTime: expect.any(Number),
                status: "unset",
                attributes: {
                    "http.request.method": "GET",
                    "server.address": "api.example",
                    "server.port": 8080,
                    "url.full": "http://api.example:8080/v1/orders/7",
                    "http.response.status_code": 200,
                },
            },
        ]);
        expect(spans.spans[0]?.endTime).toBeGreaterThanOrEqual(spans.spans[0]?.startTime ?? Infinity);
    });
});

describe("withSpan", () => {
    it("times the callback and writes an internal span that starts a trace", async () => {
        vi.useFakeTimers({ toFake: ["Date", "performance"], now: 1_700_000_000_000 });
        const spans = getMemorySpanSink();

        const result = await withSpan({ name: "load orders", spans, attributes: { "orders.page": 2 } }, async () => {
            vi.advanceTimersByTime(250);
            return "done";
        });

        expect(result).toBe("done");
        expect(spans.spans).toEqual([
            {
                traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
                spanId: expect.stringMatching(/^[0-9a-f]{16}$/),
                name: "load orders",
                kind: "internal",
                startTime: 1_700_000_000_000,
                endTime: 1_700_000_000_250,
                status: "unset",
                attributes: { "orders.page": 2 },
            },
        ]);
    });

    it("becomes a child of the parent traceparent and hands its own traceparent to the callback", async () => {
        const spans = getMemorySpanSink();
        const parent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

        const own = await withSpan({ name: "save", spans, parent }, (traceparent) => traceparent);

        expect(spans.spans[0]).toMatchObject({
            traceId: "0af7651916cd43dd8448eb211c80319c",
            parentSpanId: "b7ad6b7169203331",
        });
        expect(parseTraceparent(own)).toEqual({
            traceId: "0af7651916cd43dd8448eb211c80319c",
            spanId: spans.spans[0]?.spanId,
            sampled: true,
        });
    });

    it("parents the span of a traced fetch that is given its traceparent", async () => {
        const spans = getMemorySpanSink();
        const tracedFetch = createTracedFetch({ fetch: fetchReturning(200), spans, propagateTo: () => true });

        await withSpan({ name: "checkout", spans }, (traceparent) =>
            tracedFetch("https://api.example/v1/pay", { method: "POST", headers: { traceparent } }),
        );

        const [request, checkout] = spans.spans;
        expect(checkout?.name).toBe("checkout");
        expect(request).toMatchObject({ name: "POST", traceId: checkout?.traceId, parentSpanId: checkout?.spanId });
    });

    it("marks the span as an error and rethrows when the callback fails", async () => {
        const spans = getMemorySpanSink();
        const failure = new RangeError("out of stock");

        await expect(
            withSpan({ name: "reserve", spans }, () => {
                throw failure;
            }),
        ).rejects.toBe(failure);

        expect(spans.spans[0]).toMatchObject({ status: "error", attributes: { "error.type": "RangeError" } });
    });

    it("starts a new trace for a parent that is not valid, and writes nothing for one that is not sampled", async () => {
        const spans = getMemorySpanSink();

        await withSpan({ name: "a", spans, parent: "garbage" }, () => undefined);
        await withSpan(
            { name: "b", spans, parent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00" },
            () => undefined,
        );

        expect(spans.spans).toHaveLength(1);
        expect(spans.spans[0]).not.toHaveProperty("parentSpanId");
    });
});

describe("memory span sink", () => {
    it("keeps the latest spans up to its limit and forgets them when cleared", () => {
        const sink = getMemorySpanSink({ maxSpans: 2 });

        sink(spanRecord({ name: "first" }));
        sink(spanRecord({ name: "second" }));
        sink(spanRecord({ name: "third" }));
        expect(sink.spans.map((span) => span.name)).toEqual(["second", "third"]);

        sink.clear();
        expect(sink.spans).toEqual([]);
    });
});

describe("HTTP span sink", () => {
    it("posts spans as JSON with the batch context", async () => {
        const fetch = fetchReturning(204);
        const sink = createSink({ fetch, context: () => ({ release: "1.2.3" }) });

        sink(spanRecord({ parentSpanId: "00f067aa0ba902b7" }));
        await sink.flush();

        expect(fetch).toHaveBeenCalledWith(
            "/api/spans",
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
                spans: [
                    {
                        traceId: "0af7651916cd43dd8448eb211c80319c",
                        spanId: "b7ad6b7169203331",
                        parentSpanId: "00f067aa0ba902b7",
                        name: "GET",
                        kind: "client",
                        startTime: 1_700_000_000_000,
                        endTime: 1_700_000_000_120.5,
                        status: "unset",
                        attributes: { "http.request.method": "GET", "http.response.status_code": 200 },
                    },
                ],
            },
        ]);
    });

    it("sends a full batch at once and the rest on flush", async () => {
        const fetch = fetchReturning(204);
        const sink = createSink({ fetch, maxBatchSize: 2 });

        sink(spanRecord({ name: "one" }));
        sink(spanRecord({ name: "two" }));
        sink(spanRecord({ name: "three" }));
        await sink.flush();

        expect(sentBodies(fetch)).toMatchObject([
            { spans: [{ name: "one" }, { name: "two" }] },
            { spans: [{ name: "three" }] },
        ]);
    });

    it("holds a partial batch until the flush interval has passed", async () => {
        vi.useFakeTimers();
        const fetch = fetchReturning(204);
        const sink = createSink({ fetch, flushIntervalMs: 5000 });

        sink(spanRecord());
        await vi.advanceTimersByTimeAsync(4999);
        expect(fetch).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("retries a batch the backend could not take, and reports spans the queue had no room for", async () => {
        vi.useFakeTimers();
        const fetch = fetchReturning(503, 204);
        const sink = createSink({ fetch, maxQueueSize: 1, retryBaseDelayMs: 1000 });

        sink(spanRecord({ name: "lost" }));
        sink(spanRecord({ name: "kept" }));
        const flushed = sink.flush();
        await vi.advanceTimersByTimeAsync(1000);
        await flushed;

        expect(fetch).toHaveBeenCalledTimes(2);
        expect(sentBodies(fetch)[1]).toMatchObject({ dropped: 1, spans: [{ name: "kept" }] });
    });

    it("sends what is queued once when it is disposed, and discards what is written after", async () => {
        const fetch = fetchReturning(204);
        // With headers the sink cannot use a beacon, so the queue leaves through fetch in every environment.
        const sink = createSink({ fetch, headers: () => ({}) });

        sink(spanRecord({ name: "queued" }));
        sink.dispose();
        sink(spanRecord({ name: "late" }));
        await sink.flush();

        expect(sentBodies(fetch)).toMatchObject([{ spans: [{ name: "queued" }] }]);
    });

    it("leaves out attributes JSON cannot carry as they are", async () => {
        const fetch = fetchReturning(204);
        const sink = createSink({ fetch });
        const attributes: Record<string, unknown> = { ok: true, ratio: Number.NaN, nested: { a: 1 }, text: "kept" };

        sink(Object.assign(spanRecord(), { attributes }));
        await sink.flush();

        expect(sentBodies(fetch)).toMatchObject([{ spans: [{ attributes: { ok: true, text: "kept" } }] }]);
        expect(JSON.stringify(sentBodies(fetch))).not.toMatch(/ratio|nested/);
    });
});

describe("custom batching span sink", () => {
    it("batches spans through createBatchingSink with its own mapping and send", async () => {
        const bodies: string[] = [];
        const sink = createBatchingSink<string, SpanRecord>({
            map: (span) => `${span.name} ${span.endTime - span.startTime}`,
            serialize: (lines, dropped) => JSON.stringify({ lines, dropped }),
            send: async (body) => {
                bodies.push(body);
                return "ok";
            },
        });

        sink(spanRecord());
        await sink.flush();
        sink.dispose();

        expect(bodies.map((body) => JSON.parse(body))).toEqual([{ lines: ["GET 120.5"], dropped: 0 }]);
    });
});
