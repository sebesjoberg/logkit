import { afterEach, describe, expect, it, vi } from "vitest";
import { createBatchingSink, getConsoleSink, getHttpSink, toJsonSafe } from "../src/index.js";
import type { BatchingSink, SendOutcome } from "../src/index.js";
import { fetchReturning, logRecord } from "./helpers.js";

const sinks: BatchingSink[] = [];

function createSink(options: Partial<Parameters<typeof getHttpSink>[0]> = {}): BatchingSink {
    const sink = getHttpSink({ url: "/api/logs", ...options });
    sinks.push(sink);
    return sink;
}

function setVisibility(state: DocumentVisibilityState): void {
    Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
}

afterEach(() => {
    for (const sink of sinks.splice(0)) sink.dispose();
    Reflect.deleteProperty(document, "visibilityState");
    Reflect.deleteProperty(navigator, "sendBeacon");
});

describe("console sink in a browser", () => {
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

describe("page leave", () => {
    it("sends queued records with sendBeacon when the page is hidden", () => {
        const fetch = fetchReturning(204);
        const sendBeacon = vi.fn<Navigator["sendBeacon"]>(() => true);
        navigator.sendBeacon = sendBeacon;
        const sink = createSink({ fetch });

        sink(logRecord());
        setVisibility("hidden");

        expect(fetch).not.toHaveBeenCalled();
        expect(sendBeacon).toHaveBeenCalledTimes(1);
        const [url, body] = sendBeacon.mock.calls[0] ?? [];
        expect(url).toBe("/api/logs");
        expect(typeof body === "string" ? JSON.parse(body) : undefined).toMatchObject({
            records: [{ message: "Order 42 is late" }],
        });
    });

    it("sends queued records with sendBeacon on pagehide", () => {
        const sendBeacon = vi.fn<Navigator["sendBeacon"]>(() => true);
        navigator.sendBeacon = sendBeacon;
        const sink = createSink({ fetch: fetchReturning(204) });

        sink(logRecord());
        window.dispatchEvent(new Event("pagehide"));

        expect(sendBeacon).toHaveBeenCalledTimes(1);
    });

    it("keeps records queued when the page becomes visible", () => {
        const sendBeacon = vi.fn<Navigator["sendBeacon"]>(() => true);
        navigator.sendBeacon = sendBeacon;
        const fetch = fetchReturning(204);
        const sink = createSink({ fetch });

        sink(logRecord());
        setVisibility("visible");

        expect(sendBeacon).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });

    it("falls back to a keepalive fetch when the browser refuses the beacon", () => {
        const fetch = fetchReturning(204);
        navigator.sendBeacon = vi.fn<Navigator["sendBeacon"]>(() => false);
        const sink = createSink({ fetch });

        sink(logRecord());
        window.dispatchEvent(new Event("pagehide"));

        expect(fetch).toHaveBeenCalledWith("/api/logs", expect.objectContaining({ keepalive: true }));
    });

    it("uses a keepalive fetch on page hide when custom headers are required", () => {
        const fetch = fetchReturning(204);
        const sendBeacon = vi.fn<Navigator["sendBeacon"]>(() => true);
        navigator.sendBeacon = sendBeacon;
        const sink = createSink({ fetch, headers: () => ({ "X-CSRF-Token": "t" }) });

        sink(logRecord());
        window.dispatchEvent(new Event("pagehide"));

        expect(sendBeacon).not.toHaveBeenCalled();
        expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("X-CSRF-Token")).toBe("t");
    });

    it("stops reacting to page events after dispose", () => {
        const sendBeacon = vi.fn<Navigator["sendBeacon"]>(() => true);
        navigator.sendBeacon = sendBeacon;
        const sink = createSink({ fetch: fetchReturning(204) });

        sink(logRecord());
        sink.dispose();
        window.dispatchEvent(new Event("pagehide"));

        expect(sendBeacon).not.toHaveBeenCalled();
    });
    it("hands what is queued to send when the page is hidden and no page-hide delivery is given", () => {
        const send = vi.fn<(body: string) => Promise<SendOutcome>>(async () => "ok");
        const sink = createBatchingSink<string>({
            map: (record) => `${record.level}: ${record.message}`,
            serialize: (lines, dropped) => JSON.stringify({ lines, dropped }),
            send,
        });
        sinks.push(sink);

        sink(logRecord({ message: "leaving" }));
        window.dispatchEvent(new Event("pagehide"));

        expect(send).toHaveBeenCalledWith(JSON.stringify({ lines: ["warn: leaving"], dropped: 0 }));
    });
});

describe("JSON conversion in a browser", () => {
    it("replaces a DOM node by its node name", () => {
        expect(toJsonSafe({ element: document.createElement("div") })).toEqual({ element: "[DIV]" });
    });
});
