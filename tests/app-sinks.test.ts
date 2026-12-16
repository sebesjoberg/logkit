import { afterEach, describe, expect, it, vi } from "vitest";
import { getAppSinks } from "../src/otlp.js";
import { fetchReturning, logRecord, sentBodies, spanRecord } from "./helpers.js";

const onServer = typeof document === "undefined";

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("app sinks", () => {
    it.runIf(onServer)("send OTLP straight to the collector on a server, named by serviceName", async () => {
        const fetch = fetchReturning(200);
        vi.stubGlobal("fetch", fetch);
        const sinks = getAppSinks({
            serviceName: "shop-web",
            otlpEndpoint: () => "http://collector:4318/",
            otlpHeaders: () => ({ Authorization: "Bearer key" }),
        });

        sinks.logs(logRecord());
        sinks.spans(spanRecord());
        await sinks.flush();

        expect(new Set(fetch.mock.calls.map(([url]) => url))).toEqual(
            new Set(["http://collector:4318/v1/logs", "http://collector:4318/v1/traces"]),
        );
        expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: "Bearer key" });
        expect(JSON.stringify(sentBodies(fetch))).toContain(
            '{"key":"service.name","value":{"stringValue":"shop-web"}}',
        );
    });

    it.runIf(onServer)("send nothing from a server that has no collector", async () => {
        const fetch = fetchReturning(200);
        vi.stubGlobal("fetch", fetch);
        const sinks = getAppSinks({ serviceName: "shop-web", otlpEndpoint: () => undefined });

        sinks.logs(logRecord());
        sinks.spans(spanRecord());
        await sinks.flush();
        sinks.logs.dispose();

        expect(fetch).not.toHaveBeenCalled();
    });

    it.runIf(!onServer)(
        "post both kinds of batch to the relay in a browser, without asking for the collector",
        async () => {
            const fetch = fetchReturning(204);
            vi.stubGlobal("fetch", fetch);
            const otlpEndpoint = vi.fn<() => string>(() => "http://collector:4318");
            const sinks = getAppSinks({ serviceName: "shop-web", otlpEndpoint });

            sinks.logs(logRecord());
            sinks.spans(spanRecord());
            await sinks.flush();
            sinks.logs.dispose();
            sinks.spans.dispose();

            expect(otlpEndpoint).not.toHaveBeenCalled();
            expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/logkit", "/api/logkit"]);
            expect(sentBodies(fetch)).toEqual([
                expect.objectContaining({ records: [expect.objectContaining({ message: "Order 42 is late" })] }),
                expect.objectContaining({ spans: [spanRecord()] }),
            ]);
        },
    );

    it.runIf(!onServer)("post to another relay URL when given one, as a page resolves it", async () => {
        const fetch = fetchReturning(204);
        vi.stubGlobal("fetch", fetch);
        const sinks = getAppSinks({ serviceName: "shop-web", otlpEndpoint: () => undefined, relayUrl: "/telemetry" });

        sinks.logs(logRecord());
        await sinks.flush();
        sinks.logs.dispose();
        sinks.spans.dispose();

        expect(fetch).toHaveBeenCalledWith("/telemetry", expect.anything());
    });
});
