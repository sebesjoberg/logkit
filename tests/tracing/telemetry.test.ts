import { afterEach, describe, expect, it, vi } from "vitest";
import { createTelemetry, getHttpSinks, getMemorySink, getMemorySpanSink, parseTraceparent } from "../../src/index.js";
import type { BatchingSink, SpanRecord, TelemetryOptions } from "../../src/index.js";
import { fetchReturning, sentBodies } from "../helpers.js";
import type { FetchMock } from "../helpers.js";

const absolute = (): boolean => true;

function sentTraceparent(fetch: FetchMock, call = 0): string | null {
    return new Headers(fetch.mock.calls[call]?.[1]?.headers).get("traceparent");
}

function setup(options: Partial<TelemetryOptions> = {}) {
    const records = getMemorySink();
    const spans = getMemorySpanSink();
    const fetch = fetchReturning(200);
    const telemetry = createTelemetry({
        category: "app",
        sinks: [records],
        spans,
        fetch,
        propagateTo: absolute,
        ...options,
    });
    return { telemetry, records: records.records, spans: spans.spans, fetch };
}

function batchingSpanSink() {
    const written: SpanRecord[] = [];
    const sink = Object.assign((span: SpanRecord) => void written.push(span), {
        written,
        flush: vi.fn<() => Promise<void>>(async () => {}),
        dispose: vi.fn<() => void>(),
    });
    const typed: BatchingSink<SpanRecord> = sink;
    return Object.assign(typed, { written, flush: sink.flush, dispose: sink.dispose });
}

afterEach(() => {
    vi.useRealTimers();
});

describe("withSpan of telemetry", () => {
    it("times the callback and writes an internal span that starts a trace", async () => {
        vi.useFakeTimers({ toFake: ["Date", "performance"], now: 1_700_000_000_000 });
        const { telemetry, spans } = setup();

        const result = await telemetry.withSpan("load orders", { attributes: { "orders.page": 2 } }, async () => {
            vi.advanceTimersByTime(250);
            return "done";
        });

        expect(result).toBe("done");
        expect(spans).toEqual([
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

    it("hands the callback a span whose attributes can be set while it runs", async () => {
        const { telemetry, spans } = setup();

        await telemetry.withSpan("check out", (span) => {
            span.set("discount.applied", true);
        });

        expect(spans[0]).toMatchObject({ name: "check out", attributes: { "discount.applied": true } });
    });

    it("marks the span as an error and rethrows when the callback fails", async () => {
        const { telemetry, spans } = setup();
        const failure = new RangeError("out of stock");

        await expect(
            telemetry.withSpan("reserve", () => {
                throw failure;
            }),
        ).rejects.toBe(failure);

        expect(spans[0]).toMatchObject({ status: "error", attributes: { "error.type": "RangeError" } });
    });

    it("puts a span given as parent, or a traceparent, above the new one", async () => {
        const { telemetry, spans } = setup();
        const parent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

        await telemetry.withSpan("outer", { parent }, async (outer) => {
            await telemetry.withSpan("inner", { parent: outer }, () => undefined);
        });

        const [inner, outer] = spans;
        expect(outer).toMatchObject({ traceId: "0af7651916cd43dd8448eb211c80319c", parentSpanId: "b7ad6b7169203331" });
        expect(inner).toMatchObject({ traceId: outer?.traceId, parentSpanId: outer?.spanId });
    });

    it("parents the span of a request that is given the span's traceparent", async () => {
        const { telemetry, spans } = setup();

        await telemetry.withSpan("checkout", (span) =>
            telemetry.fetch("https://api.example/v1/pay", {
                method: "POST",
                headers: { traceparent: span.traceparent },
            }),
        );

        const [request, checkout] = spans;
        expect(checkout?.name).toBe("checkout");
        expect(request).toMatchObject({ name: "POST", traceId: checkout?.traceId, parentSpanId: checkout?.spanId });
    });

    it("starts a new trace for a parent that is not valid, and writes nothing for one that is not sampled", async () => {
        const { telemetry, spans } = setup();

        await telemetry.withSpan("a", { parent: "garbage" }, () => undefined);
        await telemetry.withSpan(
            "b",
            { parent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00" },
            () => undefined,
        );

        expect(spans).toHaveLength(1);
        expect(spans[0]).not.toHaveProperty("parentSpanId");
    });
});

describe("startSpan of telemetry", () => {
    it("writes the span once, when it ends, with what was set and failed before", () => {
        const { telemetry, spans } = setup();

        const span = telemetry.startSpan("price cart", { attributes: { "cart.items": 3 } });
        span.set("cart.total", 120.5);
        span.set("cart.bad", Number.NaN);
        span.fail(new TypeError("no price"));
        expect(spans).toEqual([]);
        span.end();
        span.end();
        span.set("cart.late", 1);

        expect(spans).toHaveLength(1);
        expect(spans[0]).toMatchObject({
            name: "price cart",
            kind: "internal",
            status: "error",
            attributes: { "cart.items": 3, "cart.total": 120.5, "error.type": "TypeError" },
        });
        expect(spans[0]?.attributes).not.toHaveProperty("cart.bad");
        expect(spans[0]?.attributes).not.toHaveProperty("cart.late");
    });

    it("ends the span when it is disposed, as a using block does", () => {
        const { telemetry, spans } = setup();
        const dispose: unknown = Reflect.get(Symbol, "dispose");
        if (typeof dispose !== "symbol") return;

        const span = telemetry.startSpan("scoped");
        const end: unknown = Reflect.get(span, dispose);
        if (typeof end === "function") end.call(span);

        expect(spans.map((written) => written.name)).toEqual(["scoped"]);
    });

    it("has a traceparent and a logger whose records carry the span's ids", () => {
        const { telemetry, records } = setup();

        const span = telemetry.startSpan("import");
        span.logger.info("Imported {count} rows", { count: 4 });

        expect(parseTraceparent(span.traceparent)).toEqual({
            traceId: span.traceId,
            spanId: span.spanId,
            sampled: true,
        });
        expect(records[0]).toMatchObject({
            category: ["app"],
            message: "Imported 4 rows",
            properties: { count: 4, traceId: span.traceId, spanId: span.spanId },
        });
    });
});

describe("fetch of telemetry", () => {
    it("logs a failed request in the fetch category with the ids of its span", async () => {
        const fetch = fetchReturning(503);
        const { telemetry, records, spans } = setup({ fetch });

        await telemetry.fetch("https://api.example/v1/orders");

        expect(records[0]).toMatchObject({
            level: "warn",
            category: ["app", "fetch"],
            properties: { status: 503, traceId: spans[0]?.traceId, spanId: spans[0]?.spanId },
        });
    });
});

describe("telemetry without spans", () => {
    it("still sets the traceparent header and gives spans ids, and writes no spans", async () => {
        const fetch = fetchReturning(200);
        const records = getMemorySink();
        const telemetry = createTelemetry({ sinks: [records], fetch, propagateTo: absolute });

        const result = await telemetry.withSpan("work", async (span) => {
            await telemetry.fetch("https://api.example/v1/orders", { headers: { traceparent: span.traceparent } });
            return span.traceId;
        });

        expect(parseTraceparent(sentTraceparent(fetch) ?? "")?.traceId).toBe(result);
        await telemetry.dispose();
    });

    it("works with no options at all", async () => {
        const telemetry = createTelemetry();

        telemetry.logger.info("nowhere");
        telemetry.startSpan("nothing").end();

        await expect(telemetry.flush()).resolves.toBeUndefined();
        await expect(telemetry.dispose()).resolves.toBeUndefined();
    });
});

describe("telemetry lifecycle", () => {
    it("flushes the sinks and the span sink", async () => {
        const spans = batchingSpanSink();
        const flushRecords = vi.fn<() => Promise<void>>(async () => {});
        const telemetry = createTelemetry({ sinks: [Object.assign(() => {}, { flush: flushRecords })], spans });

        await telemetry.flush();

        expect(flushRecords).toHaveBeenCalledTimes(1);
        expect(spans.flush).toHaveBeenCalledTimes(1);
    });

    it("flushes and disposes the span sink on dispose, once, and discards spans that end after", async () => {
        const spans = batchingSpanSink();
        const telemetry = createTelemetry({ spans });

        const running = telemetry.startSpan("running");
        const disposed = telemetry.dispose();
        expect(telemetry.dispose()).toBe(disposed);
        await disposed;
        running.end();

        expect(spans.flush).toHaveBeenCalledTimes(1);
        expect(spans.dispose).toHaveBeenCalledTimes(1);
        expect(spans.flush.mock.invocationCallOrder[0]).toBeLessThan(spans.dispose.mock.invocationCallOrder[0] ?? 0);
        expect(spans.written).toEqual([]);
    });

    it("does not reject when the span sink fails to flush or dispose", async () => {
        const spans = Object.assign(() => {}, {
            flush: async () => Promise.reject(new Error("offline")),
            dispose: () => {
                throw new Error("gone");
            },
        });
        const telemetry = createTelemetry({ spans });

        await expect(telemetry.flush()).resolves.toBeUndefined();
        await expect(telemetry.dispose()).resolves.toBeUndefined();
    });

    it("releases a combined pair, records and spans in one request, when it is disposed", async () => {
        const fetch = fetchReturning(204);
        const sinks = getHttpSinks({ url: "/api/logkit", fetch, headers: () => ({}) });
        const telemetry = createTelemetry({ sinks: [sinks.logs], spans: sinks.spans });

        telemetry.logger.warn("queued");
        telemetry.startSpan("queued").end();
        await telemetry.dispose();

        expect(sentBodies(fetch)).toMatchObject([{ records: [{ message: "queued" }], spans: [{ name: "queued" }] }]);
        sinks.logs({ timestamp: 0, level: "warn", category: [], template: "late", message: "late", properties: {} });
        await sinks.flush();
        expect(fetch).toHaveBeenCalledTimes(1);
    });
});
