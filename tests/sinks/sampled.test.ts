import { describe, expect, it, vi } from "vitest";
import { createLogger, getMemorySink, logLevels, sampled } from "../../src/index.js";
import type { LogLevel } from "../../src/index.js";
import { logRecord } from "../helpers.js";

function randomFrom(...values: number[]): () => number {
    return () => values.shift() ?? 0;
}

describe("sampled sink", () => {
    it("forwards a debug or info record only when the random number is below the rate", () => {
        const sink = getMemorySink();
        const write = sampled(sink, { rate: 0.25, random: randomFrom(0.1, 0.25, 0.9, 0.2499) });

        write(logRecord({ level: "info", message: "first" }));
        write(logRecord({ level: "info", message: "second" }));
        write(logRecord({ level: "debug", message: "third" }));
        write(logRecord({ level: "debug", message: "fourth" }));

        expect(sink.records.map((record) => record.message)).toEqual(["first", "fourth"]);
    });

    it("always forwards warn and error records, without drawing a number for them", () => {
        const sink = getMemorySink();
        const random = vi.fn<() => number>(() => 0.99);
        const write = sampled(sink, { rate: 0.01, random });

        write(logRecord({ level: "warn" }));
        write(logRecord({ level: "error" }));
        write(logRecord({ level: "info" }));

        expect(sink.records.map((record) => record.level)).toEqual(["warn", "error"]);
        expect(random).toHaveBeenCalledTimes(1);
    });

    it("samples the levels it is given and no others", () => {
        const sink = getMemorySink();
        const levels: LogLevel[] = ["debug", "warn"];
        const write = sampled(sink, { rate: 0.5, levels, random: () => 0.75 });

        for (const level of logLevels) write(logRecord({ level }));

        expect(sink.records.map((record) => record.level)).toEqual(["info", "error"]);
    });

    it("forwards everything at rate 1", () => {
        const sink = getMemorySink();
        const write = sampled(sink, { rate: 1, random: () => 0.999_999 });

        write(logRecord({ level: "debug" }));

        expect(sink.records).toHaveLength(1);
    });

    it("draws from Math.random when no random source is given", () => {
        const sink = getMemorySink();
        vi.spyOn(Math, "random").mockReturnValueOnce(0.4).mockReturnValueOnce(0.6);
        const write = sampled(sink, { rate: 0.5 });

        write(logRecord({ level: "info", message: "kept" }));
        write(logRecord({ level: "info", message: "left out" }));

        expect(sink.records.map((record) => record.message)).toEqual(["kept"]);
    });

    it.each([0, -0.5, 1.01, 10, Number.NaN, Number.POSITIVE_INFINITY])(
        "throws a RangeError for the rate %s",
        (rate) => {
            expect(() => sampled(getMemorySink(), { rate })).toThrow(RangeError);
        },
    );

    it("passes flush and dispose to the wrapped sink, and has both when the wrapped sink has neither", async () => {
        const flush = vi.fn<() => Promise<void>>(async () => {});
        const dispose = vi.fn<() => void>();
        const wrapped = sampled(
            Object.assign((): void => {}, { flush, dispose }),
            { rate: 0.5 },
        );
        const plain = sampled(getMemorySink(), { rate: 0.5 });

        await wrapped.flush?.();
        wrapped.dispose?.();
        await expect(plain.flush?.()).resolves.toBeUndefined();
        expect(() => plain.dispose?.()).not.toThrow();

        expect(flush).toHaveBeenCalledTimes(1);
        expect(dispose).toHaveBeenCalledTimes(1);
    });

    it("samples one category when it is given that category in the logger's sink list", async () => {
        const sink = getMemorySink();
        const logger = createLogger({
            category: "app",
            sinks: [
                { sink: sampled(sink, { rate: 0.5, random: randomFrom(0.9, 0.1) }), categories: [["app", "poll"]] },
                { sink, categories: [["app", "orders"]], minLevel: "info" },
            ],
        });

        logger.child("poll").info("Polled {Queue}", { Queue: "a" });
        logger.child("poll").info("Polled {Queue}", { Queue: "b" });
        logger.child("poll").warn("Poll failed");
        logger.child("orders").info("Loaded");
        logger.child("orders").debug("Below the level of its sink");
        await logger.dispose();

        expect(sink.records.map((record) => record.message)).toEqual(["Polled b", "Poll failed", "Loaded"]);
    });

    it("lets the logger report the rejection of an async sink it wraps", async () => {
        const failure = new Error("store is down");
        const onSinkError = vi.fn<(error: unknown) => void>();
        const logger = createLogger({
            onSinkError,
            sinks: [
                sampled(
                    async () => {
                        throw failure;
                    },
                    { rate: 1 },
                ),
            ],
        });

        logger.info("Saved");
        await Promise.resolve();
        await Promise.resolve();

        expect(onSinkError).toHaveBeenCalledTimes(1);
        expect(onSinkError.mock.calls[0]?.[0]).toBe(failure);
    });
});
