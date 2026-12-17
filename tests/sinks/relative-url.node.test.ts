import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger, getHttpSink, getHttpSpanSink } from "../../src/index.js";
import { createTracedFetch } from "../../src/tracing/traced-fetch.js";
import { getOtlpHttpSink } from "../../src/otlp.js";
import { captureLogger, fetchReturning, logRecord } from "../helpers.js";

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

    it("is reported once as a warning by the logger of a traced fetch whose span sink it is", async () => {
        const { logger, records } = captureLogger();
        const tracedFetch = createTracedFetch({
            logger,
            spans: getHttpSpanSink({ url: "/api/spans" }),
            fetch: fetchReturning(200),
            propagateTo: () => true,
        });

        await tracedFetch("https://api.example/orders");
        await tracedFetch("https://api.example/orders");

        expect(records).toHaveLength(1);
        expect(records[0]?.level).toBe("warn");
        expect(records[0]?.message).toContain('"/api/spans" is relative and this is not a page');
    });

    it("is reported once on the console when the traced fetch has no logger", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const tracedFetch = createTracedFetch({
            spans: getHttpSpanSink({ url: "/api/spans" }),
            fetch: fetchReturning(200),
            propagateTo: () => true,
        });

        await tracedFetch("https://api.example/orders");
        await tracedFetch("https://api.example/orders");

        expect(error).toHaveBeenCalledTimes(1);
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
