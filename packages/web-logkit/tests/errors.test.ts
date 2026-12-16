import type { LogRecord } from "@logtape/logtape";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installGlobalErrorHandlers } from "../src/index.js";
import type { GlobalErrorHandlerOptions } from "../src/index.js";
import { captureLogs } from "./helpers.js";

let records: LogRecord[];
let uninstall: (() => void) | undefined;

function install(options?: GlobalErrorHandlerOptions): void {
    uninstall = installGlobalErrorHandlers(options);
}

function raise(message: string, error: unknown = new Error(message)): void {
    const init: ErrorEventInit = {
        message,
        filename: "https://app.example/assets/app.js",
        lineno: 12,
        colno: 34,
        error,
    };
    window.dispatchEvent(new ErrorEvent("error", init));
}

function reject(reason: unknown): void {
    window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason }));
}

function summaries(): unknown[] {
    return records.map((record) => record.properties.message ?? record.properties.count);
}

describe("global error handlers", () => {
    beforeEach(async () => {
        vi.useFakeTimers();
        records = await captureLogs();
    });

    afterEach(() => {
        uninstall?.();
        uninstall = undefined;
        vi.useRealTimers();
    });

    it("logs an uncaught error with its message, location and Error object", () => {
        install();
        const error = new RangeError("index out of range");

        raise("Uncaught RangeError: index out of range", error);

        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({
            level: "error",
            category: ["unhandled"],
            rawMessage: "Uncaught error: {message}",
            properties: {
                message: "Uncaught RangeError: index out of range",
                source: "https://app.example/assets/app.js",
                line: 12,
                column: 34,
                error,
            },
        });
    });

    it("logs an unhandled promise rejection with its reason", () => {
        install({ category: ["app", "crash"] });
        const reason = new Error("request timed out");

        reject(reason);
        reject({ code: 503 });

        expect(records).toMatchObject([
            {
                level: "error",
                category: ["app", "crash"],
                rawMessage: "Unhandled promise rejection: {message}",
                properties: { message: "request timed out", error: reason },
            },
            { properties: { message: '{"code":503}', error: { code: 503 } } },
        ]);
    });

    it("logs only the first of identical consecutive errors and reports how many were collapsed", () => {
        install();

        raise("render failed");
        raise("render failed");
        raise("render failed");
        raise("save failed");
        vi.advanceTimersByTime(60_000);

        expect(summaries()).toEqual(["render failed", "save failed", 2]);
    });

    it("stops logging at the limit and then logs one summary with the suppressed count", () => {
        install({ maxErrors: 3, windowMs: 1000 });

        for (let index = 0; index < 10; index++) raise(`error ${index}`);
        expect(records).toHaveLength(3);

        vi.advanceTimersByTime(1000);
        expect(records).toHaveLength(4);
        expect(records[3]).toMatchObject({
            level: "error",
            rawMessage: "Suppressed {count} errors in the last {windowMs} ms",
            properties: { count: 7 },
        });
    });

    it("logs errors again once the rate-limit window has passed", () => {
        install({ maxErrors: 1, windowMs: 1000 });

        raise("first");
        raise("second");
        vi.advanceTimersByTime(1000);
        raise("third");

        expect(summaries()).toEqual(["first", 1, "third"]);
    });

    it("ignores the opaque cross-origin script error unless told to keep it", () => {
        install();
        raise("Script error.", null);
        expect(records).toHaveLength(0);

        uninstall?.();
        install({ ignoreScriptError: false });
        raise("Script error.", null);
        expect(records).toHaveLength(1);
    });

    it("stops logging once uninstalled", () => {
        install();
        uninstall?.();

        raise("after uninstall");
        reject(new Error("after uninstall"));

        expect(records).toHaveLength(0);
    });
});
