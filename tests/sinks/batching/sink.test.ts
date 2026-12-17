import { afterEach, describe, expect, it, vi } from "vitest";
import { createBatchingSink, createLogger, getMemorySink } from "../../../src/index.js";
import type { BatchingSink, SendOutcome } from "../../../src/index.js";
import { logRecord } from "../../helpers.js";

describe("memory sink", () => {
    it("keeps the latest records up to its limit and forgets them when cleared", () => {
        const sink = getMemorySink({ maxRecords: 2 });

        sink(logRecord({ message: "first" }));
        sink(logRecord({ message: "second" }));
        sink(logRecord({ message: "third" }));
        expect(sink.records.map((record) => record.message)).toEqual(["second", "third"]);

        sink.clear();
        expect(sink.records).toEqual([]);
    });
});

describe("custom batching sink", () => {
    const sinks: BatchingSink[] = [];

    function createSink(outcomes: SendOutcome[] = []) {
        const bodies: string[] = [];
        const send = vi.fn<(body: string) => Promise<SendOutcome>>(async (body) => {
            const outcome = outcomes.shift() ?? "ok";
            if (outcome === "ok") bodies.push(body);
            return outcome;
        });
        const sink = createBatchingSink<string>({
            maxBatchSize: 2,
            retryBaseDelayMs: 1000,
            map: (record) => `${record.level}: ${record.message}`,
            serialize: (lines, dropped) => JSON.stringify({ lines, dropped }),
            send,
        });
        sinks.push(sink);
        return { sink, bodies, send };
    }

    afterEach(() => {
        for (const sink of sinks.splice(0)) sink.dispose();
        vi.useRealTimers();
    });

    it("sends mapped records through the custom send, a full batch at once and the rest on flush", async () => {
        const { sink, bodies } = createSink();
        const logger = createLogger({ sinks: [sink] });

        logger.info("one");
        logger.warn("two");
        logger.error("three");
        await logger.flush();

        expect(bodies.map((body) => JSON.parse(body))).toEqual([
            { lines: ["info: one", "warn: two"], dropped: 0 },
            { lines: ["error: three"], dropped: 0 },
        ]);
    });

    it("retries when send asks for it or rejects, and gives up when send says drop", async () => {
        vi.useFakeTimers();
        const { sink, bodies, send } = createSink(["retry"]);
        send.mockRejectedValueOnce(new Error("offline"));

        sink(logRecord({ message: "kept" }));
        const flushed = sink.flush();
        await vi.advanceTimersByTimeAsync(5000);
        await flushed;
        expect(send).toHaveBeenCalledTimes(3);
        expect(bodies.map((body) => JSON.parse(body))).toEqual([{ lines: ["warn: kept"], dropped: 0 }]);

        const rejected = createSink(["drop"]);
        rejected.sink(logRecord());
        await rejected.sink.flush();
        expect(rejected.send).toHaveBeenCalledTimes(1);
    });

    it("sends what is queued once when the sink itself is disposed, and discards what is written afterwards", async () => {
        vi.useFakeTimers();
        const { sink, bodies, send } = createSink(["ok", "retry"]);

        sink(logRecord({ message: "one" }));
        sink(logRecord({ message: "two" }));
        sink(logRecord({ message: "three" }));
        sink.dispose();
        sink(logRecord({ message: "after dispose" }));
        sink.dispose();
        await vi.advanceTimersByTimeAsync(60_000);

        expect(bodies.map((body) => JSON.parse(body))).toEqual([{ lines: ["warn: one", "warn: two"], dropped: 0 }]);
        expect(send).toHaveBeenCalledTimes(2);
        expect(send).toHaveBeenLastCalledWith(JSON.stringify({ lines: ["warn: three"], dropped: 0 }));
    });

    it("hands a batch that is waiting to be retried to the page-hide delivery when the sink is disposed", async () => {
        vi.useFakeTimers();
        const handedOver: string[] = [];
        const send = vi.fn<(body: string) => Promise<SendOutcome>>(async () => "retry");
        const sink = createBatchingSink<string>({
            retryBaseDelayMs: 1000,
            map: (record) => record.message,
            serialize: (lines) => lines.join(","),
            send,
            sendOnPageHide: (body) => handedOver.push(body),
        });

        sink(logRecord({ message: "failed once" }));
        const flushed = sink.flush();
        await vi.advanceTimersByTimeAsync(0);
        sink(logRecord({ message: "queued" }));
        sink.dispose();
        await vi.advanceTimersByTimeAsync(60_000);
        await flushed;

        expect(handedOver).toEqual(["failed once", "queued"]);
        expect(send).toHaveBeenCalledTimes(1);
    });

    it("does not throw into the caller when the delivery on dispose throws", () => {
        const sink = createBatchingSink<string>({
            map: (record) => record.message,
            serialize: (lines) => lines.join(","),
            send: async () => "ok",
            sendOnPageHide: () => {
                throw new Error("refused");
            },
        });

        sink(logRecord());

        expect(() => sink.dispose()).not.toThrow();
    });

    it("has nothing left to send on dispose when the logger is disposed, which waits for the retries", async () => {
        vi.useFakeTimers();
        const { sink, bodies, send } = createSink(["retry"]);
        const logger = createLogger({ sinks: [sink] });

        logger.warn("kept");
        const disposed = logger.dispose();
        await vi.advanceTimersByTimeAsync(5000);
        await disposed;

        expect(bodies.map((body) => JSON.parse(body))).toEqual([{ lines: ["warn: kept"], dropped: 0 }]);
        expect(send).toHaveBeenCalledTimes(2);
    });

    it("skips a record that map throws on and keeps the others", async () => {
        const send = vi.fn<(body: string) => Promise<SendOutcome>>(async () => "ok");
        const sink = createBatchingSink<string>({
            map: (record) => {
                if (record.level === "debug") throw new Error("cannot map");
                return record.message;
            },
            serialize: (lines) => lines.join(","),
            send,
        });
        sinks.push(sink);

        expect(() => sink(logRecord({ level: "debug" }))).not.toThrow();
        sink(logRecord({ message: "kept" }));
        await sink.flush();

        expect(send).toHaveBeenCalledWith("kept");
    });
});
