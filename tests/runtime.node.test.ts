import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createTracedFetch, getConsoleSink } from "../src/index.js";
import { captureLogger, fetchReturning, logRecord } from "./helpers.js";

function runFixture(name: string): string {
    const script = fileURLToPath(new URL(`fixtures/${name}`, import.meta.url));
    return execFileSync(process.execPath, [script], { encoding: "utf8", timeout: 20_000 });
}

describe("console sink in a terminal", () => {
    it("starts each line with the time and the level", () => {
        const warn = vi.spyOn(console, "warn").mockReturnValue();
        const info = vi.spyOn(console, "info").mockReturnValue();
        const sink = getConsoleSink();

        sink(logRecord());
        sink(logRecord({ level: "info", category: [], template: "Started", properties: {} }));

        expect(warn).toHaveBeenCalledWith("2023-11-14T22:13:20.000Z WARN  [app.orders] Order 42 is late", {
            orderId: 42,
        });
        expect(info).toHaveBeenCalledWith("2023-11-14T22:13:20.000Z INFO  Started");
    });
});

describe("traced fetch without a page origin", () => {
    it("sends no traceparent by default, and still logs a failed request", async () => {
        const fetch = fetchReturning(500);
        const { logger, records } = captureLogger();
        const tracedFetch = createTracedFetch({ fetch, logger });

        await tracedFetch("https://api.example/v1/orders?token=secret");

        expect(fetch.mock.calls[0]?.[1]).toBeUndefined();
        expect(records[0]?.properties).toMatchObject({ path: "https://api.example/v1/orders", status: 500 });
        expect(records[0]?.properties).not.toHaveProperty("traceId");
    });
});

describe("the built package in plain Node", () => {
    it("logs through the HTTP sink to a local server and delivers on flush", () => {
        const output: unknown = JSON.parse(runFixture("node-smoke.mjs"));

        expect(output).toMatchObject({
            kept: 1,
            received: [
                {
                    level: "warn",
                    category: ["smoke", "orders"],
                    template: "Order {OrderId} is late",
                    message: "Order 7 is late",
                    properties: { OrderId: 7 },
                },
            ],
        });
    });

    it("lets the process exit while a batching sink still waits for its flush interval", () => {
        expect(runFixture("node-exit.mjs")).toContain("end of script");
    });

    it("lets the process exit while a batch waits to be retried against an unreachable backend", () => {
        const startedAt = Date.now();

        expect(runFixture("node-exit-retry.mjs")).toContain("end of script");
        expect(Date.now() - startedAt).toBeLessThan(10_000);
    });

    it("keeps the process alive through the retries of a flush that is awaited", () => {
        expect(runFixture("node-flush-retry.mjs")).toContain("disposed after the last attempt");
    });

    it("carries the trace id of the request through the node entry's log context", () => {
        expect(JSON.parse(runFixture("node-context.mjs"))).toEqual([
            { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", Path: "/orders" },
        ]);
    });
});
