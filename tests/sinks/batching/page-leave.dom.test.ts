import { afterEach, describe, expect, it, vi } from "vitest";
import { createBatchingSink, createLogger, getHttpSink, getHttpSinks, toJsonSafe } from "../../../src/index.js";
import type { BatchingSink, CombinedSinks, SendOutcome } from "../../../src/index.js";
import { fetchReturning, logRecord, spanRecord } from "../../helpers.js";

const sinks: BatchingSink[] = [];
const pairs: CombinedSinks[] = [];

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
    for (const pair of pairs.splice(0)) pair.dispose();
    Reflect.deleteProperty(document, "visibilityState");
    Reflect.deleteProperty(navigator, "sendBeacon");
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

    it("sends what is queued with sendBeacon on dispose and stops reacting to page events", () => {
        const sendBeacon = vi.fn<Navigator["sendBeacon"]>(() => true);
        navigator.sendBeacon = sendBeacon;
        const fetch = fetchReturning(204);
        const sink = createSink({ fetch });

        sink(logRecord());
        sink.dispose();
        expect(sendBeacon).toHaveBeenCalledTimes(1);
        expect(JSON.parse(String(sendBeacon.mock.calls[0]?.[1]))).toMatchObject({
            records: [{ message: "Order 42 is late" }],
        });

        sink(logRecord());
        window.dispatchEvent(new Event("pagehide"));
        setVisibility("hidden");

        expect(sendBeacon).toHaveBeenCalledTimes(1);
        expect(fetch).not.toHaveBeenCalled();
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

describe("page leave with combined sinks", () => {
    it("sends queued records and spans in one beacon when the page is hidden", () => {
        const fetch = fetchReturning(204);
        const sendBeacon = vi.fn<Navigator["sendBeacon"]>(() => true);
        navigator.sendBeacon = sendBeacon;
        const pair = getHttpSinks({ url: "/api/logkit", fetch });
        pairs.push(pair);

        pair.logs(logRecord());
        pair.spans(spanRecord());
        setVisibility("hidden");

        expect(fetch).not.toHaveBeenCalled();
        expect(sendBeacon).toHaveBeenCalledTimes(1);
        const [url, body] = sendBeacon.mock.calls[0] ?? [];
        expect(url).toBe("/api/logkit");
        expect(typeof body === "string" ? JSON.parse(body) : undefined).toMatchObject({
            records: [{ message: "Order 42 is late" }],
            spans: [{ name: "GET" }],
        });
    });

    it("still sends spans on page hide after the logger that owns the log sink is disposed", async () => {
        const sendBeacon = vi.fn<Navigator["sendBeacon"]>(() => true);
        navigator.sendBeacon = sendBeacon;
        const pair = getHttpSinks({ url: "/api/logkit", fetch: fetchReturning(204) });
        pairs.push(pair);
        const logger = createLogger({ sinks: [pair.logs] });

        await logger.dispose();
        pair.spans(spanRecord({ name: "late" }));
        window.dispatchEvent(new Event("pagehide"));

        expect(sendBeacon).toHaveBeenCalledTimes(1);
        expect(JSON.parse(String(sendBeacon.mock.calls[0]?.[1]))).toEqual({
            context: {},
            dropped: 0,
            spans: [spanRecord({ name: "late" })],
        });
    });
});

describe("JSON conversion in a browser", () => {
    it("replaces a DOM node by its node name", () => {
        expect(toJsonSafe({ element: document.createElement("div") })).toEqual({ element: "[DIV]" });
    });
});
