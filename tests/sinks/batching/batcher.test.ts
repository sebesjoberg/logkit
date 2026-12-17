import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBatcher } from "../../../src/sinks/batching/batcher.js";
import type { BatcherConfig, SendOutcome } from "../../../src/sinks/batching/batcher.js";

interface Sent {
    items: string[];
    dropped: number;
}

function parse(body: string): Sent {
    return JSON.parse(body);
}

function setup(overrides: Partial<BatcherConfig<string>> = {}, outcomes: SendOutcome[] = []) {
    const sent: Sent[] = [];
    const beacons: Sent[] = [];
    const send = vi.fn<(body: string) => Promise<SendOutcome>>(async (body) => {
        const outcome = outcomes.shift() ?? "ok";
        if (outcome === "ok") sent.push(parse(body));
        return outcome;
    });
    const batcher = createBatcher<string>({
        maxBatchSize: 3,
        flushIntervalMs: 5000,
        retryBaseDelayMs: 1000,
        serialize: (items, dropped) => JSON.stringify({ items, dropped }),
        transport: { send, sendOnPageHide: (body) => beacons.push(parse(body)) },
        ...overrides,
    });
    return { batcher, sent, beacons, send };
}

describe("batcher", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("sends as soon as a full batch is queued", async () => {
        const { batcher, sent } = setup();

        batcher.add("a");
        batcher.add("b");
        batcher.add("c");
        await vi.advanceTimersByTimeAsync(0);

        expect(sent).toEqual([{ items: ["a", "b", "c"], dropped: 0 }]);
    });

    it("holds a partial batch until the flush interval has passed", async () => {
        const { batcher, sent } = setup();

        batcher.add("a");
        await vi.advanceTimersByTimeAsync(4999);
        expect(sent).toEqual([]);

        await vi.advanceTimersByTimeAsync(1);
        expect(sent).toEqual([{ items: ["a"], dropped: 0 }]);
    });

    it("sends a partial batch at once when flushed", async () => {
        const { batcher, sent } = setup();

        batcher.add("a");
        await batcher.flush();

        expect(sent).toEqual([{ items: ["a"], dropped: 0 }]);
    });

    it("leaves records that arrive during a send for the next interval", async () => {
        const { batcher, sent, send } = setup();
        send.mockImplementationOnce(async (body) => {
            batcher.add("late");
            sent.push(JSON.parse(body));
            return "ok";
        });

        batcher.add("a");
        await batcher.flush();
        expect(sent).toEqual([{ items: ["a"], dropped: 0 }]);

        await vi.advanceTimersByTimeAsync(5000);
        expect(sent).toEqual([
            { items: ["a"], dropped: 0 },
            { items: ["late"], dropped: 0 },
        ]);
    });

    it("discards the oldest records when the queue is full and reports the count in the next batch", async () => {
        const { batcher, sent } = setup({ maxBatchSize: 10, maxQueueSize: 2 });

        batcher.add("a");
        batcher.add("b");
        batcher.add("c");
        batcher.add("d");
        await batcher.flush();
        batcher.add("e");
        await batcher.flush();

        expect(sent).toEqual([
            { items: ["c", "d"], dropped: 2 },
            { items: ["e"], dropped: 0 },
        ]);
    });

    it("splits a batch that exceeds the payload limit", async () => {
        const { batcher, sent } = setup({ maxBatchSize: 4, maxPayloadBytes: 80 });
        const item = "x".repeat(20);

        batcher.add(`${item}1`);
        batcher.add(`${item}2`);
        batcher.add(`${item}3`);
        await batcher.flush();

        expect(sent.map((batch) => batch.items.length)).toEqual([2, 1]);
        expect(sent.flatMap((batch) => batch.items)).toEqual([`${item}1`, `${item}2`, `${item}3`]);
    });

    it("measures the payload limit in bytes, not characters", async () => {
        const { batcher, sent } = setup({ maxBatchSize: 2, maxPayloadBytes: 60 });

        batcher.add("ååååååååååå");
        batcher.add("ååååååååååå");
        await batcher.flush();

        expect(sent.map((batch) => batch.items.length)).toEqual([1, 1]);
    });

    it("discards a single record that can never fit and counts it as dropped", async () => {
        const { batcher, sent } = setup({ maxPayloadBytes: 60 });

        batcher.add("x".repeat(100));
        batcher.add("small");
        await batcher.flush();

        expect(sent).toEqual([{ items: ["small"], dropped: 1 }]);
    });

    it("retries a failed batch with growing delays and delivers it once the backend recovers", async () => {
        vi.spyOn(Math, "random").mockReturnValue(1);
        const { batcher, sent, send } = setup({}, ["retry", "retry", "ok"]);

        batcher.add("a");
        const flushed = batcher.flush();
        await vi.advanceTimersByTimeAsync(999);
        expect(send).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(send).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1999);
        expect(send).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        await flushed;

        expect(sent).toEqual([{ items: ["a"], dropped: 0 }]);
    });

    it("gives up after the last attempt and reports the lost records in the next batch", async () => {
        const { batcher, sent, send } = setup({ maxAttempts: 3 }, ["retry", "retry", "retry"]);

        batcher.add("a");
        batcher.add("b");
        const flushed = batcher.flush();
        await vi.advanceTimersByTimeAsync(10_000);
        await flushed;
        expect(send).toHaveBeenCalledTimes(3);

        batcher.add("c");
        await batcher.flush();
        expect(sent).toEqual([{ items: ["c"], dropped: 2 }]);
    });

    it("does not retry a batch the backend rejects outright", async () => {
        const { batcher, send } = setup({}, ["drop"]);

        batcher.add("a");
        await batcher.flush();
        await vi.advanceTimersByTimeAsync(60_000);

        expect(send).toHaveBeenCalledTimes(1);
    });

    it("never rejects or throws when the transport or the serializer throws", async () => {
        const { batcher, send } = setup({
            serialize: (items) => {
                if (items.includes("bad")) throw new Error("cannot serialize");
                return JSON.stringify({ items, dropped: 0 });
            },
            maxAttempts: 1,
        });
        send.mockRejectedValueOnce(new Error("transport exploded"));

        batcher.add("a");
        await expect(batcher.flush()).resolves.toBeUndefined();
        expect(() => batcher.add("bad")).not.toThrow();
        await expect(batcher.flush()).resolves.toBeUndefined();
    });

    it("hands everything queued to the page-hide transport, including a batch waiting to be retried", async () => {
        const { batcher, beacons, send } = setup({}, ["retry"]);

        batcher.add("a");
        const flushed = batcher.flush();
        await vi.advanceTimersByTimeAsync(0);
        batcher.add("b");
        batcher.flushOnPageHide();
        await vi.advanceTimersByTimeAsync(60_000);
        await flushed;

        expect(beacons).toEqual([
            { items: ["a"], dropped: 0 },
            { items: ["b"], dropped: 0 },
        ]);
        expect(send).toHaveBeenCalledTimes(1);
    });

    it("stops sending after dispose", async () => {
        const { batcher, send } = setup();

        batcher.add("a");
        batcher.dispose();
        batcher.add("b");
        await vi.advanceTimersByTimeAsync(60_000);

        expect(send).not.toHaveBeenCalled();
    });
});
