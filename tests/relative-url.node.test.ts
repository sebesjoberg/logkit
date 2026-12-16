import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger, getHttpSink, getHttpSpanSink } from "../src/index.js";
import { getOtlpHttpSink } from "../src/otlp.js";
import { fetchReturning, logRecord, spanRecord } from "./helpers.js";

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("a network sink with a relative URL on a server", () => {
    it("reports once through onSinkError, sends nothing and does not hold up flush", async () => {
        const fetch = fetchReturning(204);
        vi.stubGlobal("fetch", fetch);
        const errors: unknown[] = [];
        const logger = createLogger({
            sinks: [getHttpSink({ url: "/api/logs" })],
            onSinkError: (error) => errors.push(error),
        });

        logger.info("first");
        logger.info("second");
        const started = Date.now();
        await logger.flush();

        expect(Date.now() - started).toBeLessThan(100);
        expect(fetch).not.toHaveBeenCalled();
        expect(errors).toHaveLength(1);
        expect(String(errors[0])).toContain('"/api/logs" is relative and this is not a page');
    });

    it("reports once on the console by default", () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const logger = createLogger({ sinks: [getOtlpHttpSink({ url: "/otlp/v1/logs", resource: {} })] });

        logger.info("first");
        logger.info("second");

        expect(error).toHaveBeenCalledTimes(1);
    });

    it("throws on the first span only and discards the rest", () => {
        const sink = getHttpSpanSink({ url: "/api/spans" });

        expect(() => sink(spanRecord())).toThrow("is relative");
        expect(() => sink(spanRecord())).not.toThrow();
    });

    it("keeps sending to an absolute URL", async () => {
        const fetch = fetchReturning(204);
        vi.stubGlobal("fetch", fetch);
        const sink = getHttpSink({ url: "https://logs.example/api/logs" });

        sink(logRecord());
        await sink.flush();

        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("leaves a relative URL to a fetch the caller supplied", async () => {
        const fetch = fetchReturning(204);
        const sink = getHttpSink({ url: "/api/logs", fetch });

        sink(logRecord());
        await sink.flush();

        expect(fetch).toHaveBeenCalledWith("/api/logs", expect.anything());
    });
});
