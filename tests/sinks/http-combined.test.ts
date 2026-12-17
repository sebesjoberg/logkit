import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger, getHttpSinks } from "../../src/index.js";
import type { CombinedSinks } from "../../src/index.js";
import { fetchReturning, logRecord, sentBodies, spanRecord } from "../helpers.js";

const created: CombinedSinks[] = [];

// With headers the sinks cannot use a beacon, so what dispose sends leaves through fetch in every environment.
function createSinks(options: Partial<Parameters<typeof getHttpSinks>[0]> = {}): CombinedSinks {
    const sinks = getHttpSinks({ url: "/api/logkit", headers: () => ({}), ...options });
    created.push(sinks);
    return sinks;
}

afterEach(() => {
    for (const sinks of created.splice(0)) sinks.dispose();
    vi.useRealTimers();
});

describe("combined HTTP sinks", () => {
    it("post records and spans in one body to one URL, with the batch context", async () => {
        const fetch = fetchReturning(204);
        const sinks = createSinks({ fetch, context: () => ({ release: "1.2.3" }) });

        sinks.logs(logRecord());
        sinks.spans(spanRecord());
        await sinks.flush();

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch).toHaveBeenCalledWith("/api/logkit", expect.objectContaining({ method: "POST", keepalive: true }));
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
                spans: [spanRecord()],
            },
        ]);
    });

    it("leave out the array of a kind the batch has none of", async () => {
        const fetch = fetchReturning(204);
        const sinks = createSinks({ fetch });

        sinks.logs(logRecord());
        await sinks.logs.flush();
        sinks.spans(spanRecord());
        await sinks.spans.flush();

        expect(sentBodies(fetch)).toEqual([
            { context: {}, dropped: 0, records: [expect.objectContaining({ message: "Order 42 is late" })] },
            { context: {}, dropped: 0, spans: [spanRecord()] },
        ]);
    });

    it("count records and spans together toward a full batch, and flush the shared batch from either sink", async () => {
        const fetch = fetchReturning(204);
        const sinks = createSinks({ fetch, maxBatchSize: 2 });

        sinks.logs(logRecord({ message: "one" }));
        sinks.spans(spanRecord({ name: "two" }));
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
        sinks.spans(spanRecord({ name: "three" }));
        sinks.logs(logRecord({ message: "four" }));
        sinks.logs(logRecord({ message: "five" }));
        await sinks.spans.flush();

        expect(sentBodies(fetch)).toMatchObject([
            { records: [{ message: "one" }], spans: [{ name: "two" }] },
            { records: [{ message: "four" }], spans: [{ name: "three" }] },
            { records: [{ message: "five" }] },
        ]);
    });

    it("share one timer for both kinds", async () => {
        vi.useFakeTimers();
        const fetch = fetchReturning(204);
        const sinks = createSinks({ fetch, flushIntervalMs: 5000 });

        sinks.logs(logRecord());
        await vi.advanceTimersByTimeAsync(3000);
        sinks.spans(spanRecord());
        await vi.advanceTimersByTimeAsync(2000);

        expect(sentBodies(fetch)).toMatchObject([{ records: [{}], spans: [{}] }]);
    });

    it("report what the shared queue had no room for, of either kind, in one dropped count", async () => {
        const fetch = fetchReturning(204);
        const sinks = createSinks({ fetch, maxQueueSize: 2 });

        sinks.spans(spanRecord({ name: "lost" }));
        sinks.logs(logRecord({ message: "lost" }));
        sinks.logs(logRecord({ message: "kept" }));
        sinks.spans(spanRecord({ name: "kept" }));
        await sinks.flush();

        expect(sentBodies(fetch)).toMatchObject([
            { dropped: 2, records: [{ message: "kept" }], spans: [{ name: "kept" }] },
        ]);
    });

    it("split a batch over the byte cap into requests that each fit, keeping both kinds", async () => {
        const fetch = fetchReturning(204);
        const sinks = createSinks({ fetch, maxPayloadBytes: 1500 });
        const padding = "x".repeat(300);

        for (let index = 0; index < 3; index++) {
            sinks.logs(logRecord({ message: `record ${index}`, properties: { padding } }));
            sinks.spans(spanRecord({ name: `span ${index}`, attributes: { padding } }));
        }
        await sinks.flush();

        const bodies = fetch.mock.calls.map(([, init]) => String(init?.body));
        expect(bodies.length).toBeGreaterThan(1);
        for (const body of bodies) expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(1500);
        const sent = sentBodies(fetch).map((body) => JSON.stringify(body));
        for (let index = 0; index < 3; index++) {
            expect(sent.filter((body) => body.includes(`record ${index}`))).toHaveLength(1);
            expect(sent.filter((body) => body.includes(`span ${index}`))).toHaveLength(1);
        }
    });

    it("keep sending spans after the logger that owns the log sink is disposed", async () => {
        const fetch = fetchReturning(204);
        const sinks = createSinks({ fetch });
        const logger = createLogger({ sinks: [sinks.logs] });

        logger.warn("before dispose");
        sinks.spans(spanRecord({ name: "queued" }));
        await logger.dispose();
        sinks.logs(logRecord({ message: "after dispose" }));
        sinks.spans(spanRecord({ name: "later" }));
        await sinks.spans.flush();

        expect(sentBodies(fetch)).toMatchObject([
            { records: [{ message: "before dispose" }], spans: [{ name: "queued" }] },
            { spans: [{ name: "later" }] },
        ]);
        expect(JSON.stringify(sentBodies(fetch))).not.toContain("after dispose");
    });

    it("send what is queued once when both are disposed, and discard what is written after", async () => {
        const fetch = fetchReturning(204);
        const sinks = createSinks({ fetch });

        sinks.logs(logRecord({ message: "queued" }));
        sinks.spans(spanRecord({ name: "queued" }));
        sinks.logs.dispose();
        expect(fetch).not.toHaveBeenCalled();
        sinks.spans.dispose();
        sinks.spans.dispose();
        sinks.logs(logRecord({ message: "late" }));
        sinks.spans(spanRecord({ name: "late" }));
        await sinks.flush();

        expect(sentBodies(fetch)).toMatchObject([{ records: [{ message: "queued" }], spans: [{ name: "queued" }] }]);
    });

    it("dispose both sinks at once with the dispose of the pair", async () => {
        const fetch = fetchReturning(204);
        const sinks = createSinks({ fetch });

        sinks.spans(spanRecord({ name: "queued" }));
        sinks.dispose();
        sinks.spans(spanRecord({ name: "late" }));
        await sinks.flush();

        expect(sentBodies(fetch)).toMatchObject([{ spans: [{ name: "queued" }] }]);
    });
});
