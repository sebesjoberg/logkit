import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTraceparent, parseTraceparent } from "../../src/index.js";
import { createTracedFetch } from "../../src/tracing/traced-fetch.js";
import type { LogRecord, RootLogger } from "../../src/index.js";
import { captureLogger, fetchReturning } from "../helpers.js";
import type { FetchMock } from "../helpers.js";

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

function toApi(url: URL): boolean {
    return url.hostname === "api.example";
}

describe("traced fetch with its own propagation rule", () => {
    let logger: RootLogger;
    let records: readonly LogRecord[];

    beforeEach(() => {
        ({ logger, records } = captureLogger({ category: "fetch" }));
    });

    it("sends traceparent to a matching absolute URL and logs a warning with the same trace id on 500", async () => {
        const fetch = fetchReturning(503);
        const tracedFetch = createTracedFetch({ fetch, logger, propagateTo: toApi });

        const response = await tracedFetch("https://api.example/v1/orders/7?token=secret", { method: "post" });

        const sent = parseTraceparent(sentTraceparent(fetch) ?? "");
        expect(response.status).toBe(503);
        expect(records).toMatchObject([
            {
                level: "warn",
                properties: {
                    traceId: sent?.traceId,
                    spanId: sent?.spanId,
                    method: "POST",
                    path: "https://api.example/v1/orders/7",
                    status: 503,
                },
            },
        ]);
        expect(JSON.stringify(records)).not.toContain("secret");
    });

    it("leaves a URL the rule does not match without a header", async () => {
        const fetch = fetchReturning(200);
        const tracedFetch = createTracedFetch({ fetch, logger, propagateTo: toApi });

        await tracedFetch("https://cdn.example/data.json");

        expect(fetch.mock.calls[0]?.[1]).toBeUndefined();
    });

    it("logs a warning and rethrows the same error when the network fails", async () => {
        const failure = new TypeError("fetch failed");
        const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(failure);
        const tracedFetch = createTracedFetch({ fetch, logger, propagateTo: toApi });

        await expect(tracedFetch("https://api.example/v1/orders")).rejects.toBe(failure);

        expect(records).toMatchObject([{ level: "warn", properties: { reason: "fetch failed", error: failure } }]);
    });
});
