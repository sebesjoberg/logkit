import { afterEach, describe, expect, it, vi } from "vitest";
import { createBatchingSink, createLogger, getConsoleSink, getMemorySink } from "../src/index.js";
import type { BatchingSink, SendOutcome } from "../src/index.js";
import { logRecord } from "./helpers.js";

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

describe("console sink", () => {
    it("writes each level with the matching console method, with the category, message and properties", () => {
        const warn = vi.spyOn(console, "warn").mockReturnValue();
        const error = vi.spyOn(console, "error").mockReturnValue();
        const sink = getConsoleSink();

        sink(logRecord());
        sink(logRecord({ level: "error", category: [], template: "Save failed", properties: {} }));

        expect(warn).toHaveBeenCalledWith("[app.orders] Order 42 is late", { orderId: 42 });
        expect(error).toHaveBeenCalledWith("Save failed");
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
        const logger = createLogger({ sinks: [sink], captureGlobalErrors: false });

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

    it("hands what is queued to send when the page is hidden and no page-hide delivery is given", () => {
        const { sink, send } = createSink();

        sink(logRecord({ message: "leaving" }));
        window.dispatchEvent(new Event("pagehide"));

        expect(send).toHaveBeenCalledWith(JSON.stringify({ lines: ["warn: leaving"], dropped: 0 }));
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
