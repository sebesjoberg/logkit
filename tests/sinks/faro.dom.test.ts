import { afterEach, describe, expect, it, vi } from "vitest";
import { getFaroSinks } from "../../src/faro.js";
import type { CombinedSinks } from "../../src/index.js";
import { fetchReturning, logRecord, spanRecord } from "../helpers.js";

const created: CombinedSinks[] = [];

afterEach(() => {
    for (const sinks of created.splice(0)) sinks.dispose();
    Reflect.deleteProperty(document, "visibilityState");
    Reflect.deleteProperty(navigator, "sendBeacon");
});

describe("Faro sinks on page hide", () => {
    it("send the payload as an application/json beacon, which the receivers require", async () => {
        const fetch = fetchReturning(202);
        const sendBeacon = vi.fn<Navigator["sendBeacon"]>(() => true);
        navigator.sendBeacon = sendBeacon;
        const sinks = getFaroSinks({ url: "https://collector.example/collect", app: { name: "shop" }, fetch });
        created.push(sinks);

        sinks.logs(logRecord());
        sinks.spans(spanRecord());
        Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));

        expect(fetch).not.toHaveBeenCalled();
        expect(sendBeacon).toHaveBeenCalledTimes(1);
        const [url, body] = sendBeacon.mock.calls[0] ?? [];
        expect(url).toBe("https://collector.example/collect");
        expect(body).toBeInstanceOf(Blob);
        const blob = body instanceof Blob ? body : new Blob();
        expect(blob.type).toBe("application/json");
        expect(JSON.parse(await blob.text())).toMatchObject({
            meta: { app: { name: "shop" } },
            logs: [{ message: "Order 42 is late" }],
            traces: { resourceSpans: [{ scopeSpans: [{ spans: [{ name: "GET" }] }] }] },
        });
    });
});
