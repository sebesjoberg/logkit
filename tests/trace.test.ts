import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTraceparent, createTracedFetch, parseTraceparent } from "../src/index.js";
import type { LogRecord, RootLogger } from "../src/index.js";
import { captureLogger, fetchReturning } from "./helpers.js";
import type { FetchMock } from "./helpers.js";

function sentTraceparent(fetch: FetchMock): string | null {
    return new Headers(fetch.mock.calls[0]?.[1]?.headers).get("traceparent");
}

describe("traceparent", () => {
    it("creates a version 00 sampled header with fresh random ids", () => {
        const first = createTraceparent();
        const second = createTraceparent();

        expect(first).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
        expect(parseTraceparent(first)?.traceId).not.toBe(parseTraceparent(second)?.traceId);
    });

    it("parses a valid header into its parts", () => {
        expect(parseTraceparent("00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01")).toEqual({
            traceId: "0af7651916cd43dd8448eb211c80319c",
            spanId: "b7ad6b7169203331",
            sampled: true,
        });
        expect(parseTraceparent("00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00")?.sampled).toBe(false);
    });

    it.each([
        ["nothing in it", ""],
        ["uppercase hex", "00-0AF7651916CD43DD8448EB211C80319C-b7ad6b7169203331-01"],
        ["an all-zero trace id", "00-00000000000000000000000000000000-b7ad6b7169203331-01"],
        ["an all-zero span id", "00-0af7651916cd43dd8448eb211c80319c-0000000000000000-01"],
        ["the forbidden version", "ff-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"],
        ["a short trace id", "00-0af7651916cd43dd-b7ad6b7169203331-01"],
        ["an extra field on version 00", "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01-extra"],
    ])("rejects a header with %s", (_name, header) => {
        expect(parseTraceparent(header)).toBeUndefined();
    });
});

describe("traced fetch", () => {
    let logger: RootLogger;
    let records: readonly LogRecord[];

    beforeEach(() => {
        ({ logger, records } = captureLogger({ category: "fetch" }));
    });

    it("adds a traceparent header to a same-origin request and keeps the caller's headers", async () => {
        const fetch = fetchReturning(200);
        const tracedFetch = createTracedFetch({ fetch, logger });

        await tracedFetch("/api/orders", { headers: { Accept: "application/json" } });

        expect(sentTraceparent(fetch)).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
        expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("Accept")).toBe("application/json");
        expect(records).toHaveLength(0);
    });

    it("does not send traceparent to another origin", async () => {
        const fetch = fetchReturning(200);
        const tracedFetch = createTracedFetch({ fetch, logger });

        await tracedFetch("https://cdn.example/data.json");
        await tracedFetch(new Request("https://other.example/api"));

        expect(fetch.mock.calls.map((call) => call[1])).toEqual([undefined, undefined]);
    });

    it("sends traceparent to another origin that propagateTo allows", async () => {
        const fetch = fetchReturning(200);
        const tracedFetch = createTracedFetch({ fetch, logger, propagateTo: (url) => url.hostname === "api.example" });

        await tracedFetch("https://api.example/v1/orders");

        expect(sentTraceparent(fetch)).not.toBeNull();
    });

    it("logs a warning with the request's trace id when the server answers 500, and returns the response", async () => {
        const fetch = fetchReturning(503);
        const tracedFetch = createTracedFetch({ fetch, logger });

        const response = await tracedFetch("/api/orders/7?token=secret&page=2", { method: "post" });

        const sent = parseTraceparent(sentTraceparent(fetch) ?? "");
        expect(response.status).toBe(503);
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({
            level: "warn",
            category: ["fetch"],
            properties: {
                traceId: sent?.traceId,
                spanId: sent?.spanId,
                method: "POST",
                path: "/api/orders/7",
                status: 503,
                durationMs: expect.any(Number),
            },
        });
        expect(JSON.stringify(records[0])).not.toContain("secret");
    });

    it("logs a warning and rethrows the same error when the network fails", async () => {
        const failure = new TypeError("Failed to fetch");
        const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(failure);
        const tracedFetch = createTracedFetch({ fetch, logger });

        await expect(tracedFetch("/api/orders?q=private")).rejects.toBe(failure);

        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({
            level: "warn",
            properties: {
                traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
                method: "GET",
                path: "/api/orders",
                reason: "Failed to fetch",
                error: failure,
            },
        });
    });

    it("logs a failed cross-origin request without a trace id and with its origin in the path", async () => {
        const fetch = fetchReturning(500);
        const tracedFetch = createTracedFetch({ fetch, logger });

        await tracedFetch("https://cdn.example/data.json?sig=abc");

        expect(records[0]?.properties).toMatchObject({ path: "https://cdn.example/data.json", status: 500 });
        expect(records[0]?.properties).not.toHaveProperty("traceId");
    });

    it("stays silent for client errors and for requests the caller aborted", async () => {
        const controller = new AbortController();
        const fetch = fetchReturning(404);
        fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
        fetch.mockImplementationOnce(async () => {
            controller.abort();
            throw new DOMException("aborted", "AbortError");
        });
        const tracedFetch = createTracedFetch({ fetch, logger });

        await tracedFetch("/api/missing");
        await expect(tracedFetch("/api/slow", { signal: controller.signal })).rejects.toThrow("aborted");

        expect(records).toHaveLength(0);
    });

    it("still sends traceparent and returns the response when it has no logger", async () => {
        const fetch = fetchReturning(500);
        const tracedFetch = createTracedFetch({ fetch });

        const response = await tracedFetch("/api/orders");

        expect(response.status).toBe(500);
        expect(sentTraceparent(fetch)).not.toBeNull();
    });

    it("continues a trace when the caller already set traceparent", async () => {
        const fetch = fetchReturning(500);
        const tracedFetch = createTracedFetch({ fetch, logger });
        const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

        await tracedFetch("/api/orders", { headers: { traceparent } });

        expect(sentTraceparent(fetch)).toBe(traceparent);
        expect(records[0]?.properties.traceId).toBe("0af7651916cd43dd8448eb211c80319c");
    });
});
