import { getLogger } from "@logtape/logtape";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { configureWebLogging } from "../src/index.js";
import type { WebLogging, WebLoggingOptions } from "../src/index.js";
import { fetchReturning, sentBodies } from "./helpers.js";
import type { FetchMock } from "./helpers.js";

let logging: WebLogging | undefined;
let fetch: FetchMock;
let consoleDebug: MockInstance<typeof console.debug>;
let consoleInfo: MockInstance<typeof console.info>;

async function configureWith(options: WebLoggingOptions = {}): Promise<WebLogging> {
    logging = await configureWebLogging({ http: { url: "/api/logs", fetch }, ...options });
    return logging;
}

function messagesOf(body: unknown): unknown[] {
    if (typeof body !== "object" || body === null || !("records" in body) || !Array.isArray(body.records)) return [];
    return body.records.map((record: { message?: unknown }) => record.message);
}

function sentMessages(): unknown[] {
    return sentBodies(fetch).flatMap(messagesOf);
}

function raiseError(): void {
    window.dispatchEvent(new ErrorEvent("error", { message: "boom", error: new Error("boom") }));
}

describe("configureWebLogging", () => {
    beforeEach(() => {
        fetch = fetchReturning(204);
        localStorage.clear();
        consoleDebug = vi.spyOn(console, "debug").mockReturnValue();
        consoleInfo = vi.spyOn(console, "info").mockReturnValue();
        vi.spyOn(console, "warn").mockReturnValue();
        vi.spyOn(console, "error").mockReturnValue();
    });

    afterEach(async () => {
        await logging?.dispose();
        logging = undefined;
    });

    it("writes debug to the console but sends only warnings and above to the backend", async () => {
        const handle = await configureWith();
        const logger = getLogger(["app"]);

        logger.debug("cache miss");
        logger.info("page loaded");
        logger.warn("slow response");
        logger.error("save failed");
        await handle.flush();

        expect(consoleDebug).toHaveBeenCalledTimes(1);
        expect(consoleInfo).toHaveBeenCalledTimes(1);
        expect(sentMessages()).toEqual(["slow response", "save failed"]);
    });

    it("applies the minimum level configured per sink", async () => {
        const handle = await configureWith({
            console: { level: "error" },
            http: { url: "/api/logs", fetch, level: "info" },
        });
        const logger = getLogger(["app"]);

        logger.debug("cache miss");
        logger.info("page loaded");
        await handle.flush();

        expect(consoleDebug).not.toHaveBeenCalled();
        expect(consoleInfo).not.toHaveBeenCalled();
        expect(sentMessages()).toEqual(["page loaded"]);
    });

    it("sends verbose records when the level override is stored in localStorage", async () => {
        localStorage.setItem("web-logkit:level", "debug");
        const handle = await configureWith();

        getLogger(["app"]).debug("cache miss");
        await handle.flush();

        expect(sentMessages()).toEqual(["cache miss"]);
    });

    it("reads the override from a custom key and ignores a value that is not a level", async () => {
        localStorage.setItem("support:level", "loud");
        const handle = await configureWith({ levelOverrideKey: "support:level" });

        getLogger(["app"]).debug("cache miss");
        await handle.flush();

        expect(handle.getLevelOverride()).toBeUndefined();
        expect(sentMessages()).toEqual([]);
    });

    it("switches the override at runtime and remembers it for the next page load", async () => {
        const handle = await configureWith();
        const logger = getLogger(["app"]);

        handle.setLevelOverride("debug");
        logger.debug("verbose on");
        handle.setLevelOverride(undefined);
        logger.debug("verbose off");
        await handle.flush();

        expect(sentMessages()).toEqual(["verbose on"]);
        expect(localStorage.getItem("web-logkit:level")).toBeNull();
        handle.setLevelOverride("trace");
        expect(localStorage.getItem("web-logkit:level")).toBe("trace");
    });

    it("sends uncaught errors to the backend unless the global handlers are turned off", async () => {
        const handle = await configureWith();
        raiseError();
        await handle.flush();
        expect(sentMessages()).toEqual(["Uncaught error: boom"]);

        await handle.dispose();
        fetch.mockClear();
        const withoutHandlers = await configureWith({ globalErrors: false });
        raiseError();
        await withoutHandlers.flush();
        expect(sentMessages()).toEqual([]);
    });

    it("does not send the backend its own delivery failures", async () => {
        fetch.mockRejectedValue(new TypeError("Failed to fetch"));
        const handle = await configureWith({ http: { url: "/api/logs", fetch, maxAttempts: 1 } });

        getLogger(["app"]).error("save failed");
        await handle.flush();
        await handle.flush();

        expect(fetch).toHaveBeenCalledTimes(1);
    });
});
