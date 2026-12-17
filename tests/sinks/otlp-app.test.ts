import { afterEach, describe, expect, it, vi } from "vitest";
import { createTelemetry } from "../../src/index.js";
import { getAppSinks } from "../../src/otlp.js";
import { fetchReturning, logRecord, sentBodies, spanRecord } from "../helpers.js";

const onServer = typeof document === "undefined";

afterEach(() => {
    vi.unstubAllGlobals();
});

// The console sink's text arguments: a leading "%s" only keeps a % in the line from being read as a specifier.
function text(args: unknown[]): string {
    return (args[0] === "%s" ? args.slice(1) : args).map(String).join(" ");
}

// The text each console method was given, split into lines; in Node, log, info and debug write to stdout, and
// warn and error to stderr.
function captureConsole(): { stdout: () => string[]; stderr: () => string[]; calls: () => unknown[][] } {
    const spies = {
        log: vi.spyOn(console, "log").mockImplementation(() => {}),
        info: vi.spyOn(console, "info").mockImplementation(() => {}),
        debug: vi.spyOn(console, "debug").mockImplementation(() => {}),
        warn: vi.spyOn(console, "warn").mockImplementation(() => {}),
        error: vi.spyOn(console, "error").mockImplementation(() => {}),
    };
    const lines = (...methods: (keyof typeof spies)[]): string[] =>
        methods.flatMap((method) => spies[method].mock.calls.flatMap((args) => text(args).split("\n")));
    return {
        stdout: () => lines("log", "info", "debug"),
        stderr: () => lines("warn", "error"),
        calls: () => Object.values(spies).flatMap((spy) => spy.mock.calls),
    };
}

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
        sinks.dispose();

        expect(fetch).not.toHaveBeenCalled();
    });

    it.runIf(!onServer)(
        "post records and spans to the relay in one batch in a browser, without asking for the collector",
        async () => {
            const fetch = fetchReturning(204);
            vi.stubGlobal("fetch", fetch);
            const otlpEndpoint = vi.fn<() => string>(() => "http://collector:4318");
            const sinks = getAppSinks({ serviceName: "shop-web", otlpEndpoint });

            sinks.logs(logRecord());
            sinks.spans(spanRecord());
            await sinks.flush();
            sinks.dispose();

            expect(otlpEndpoint).not.toHaveBeenCalled();
            expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/logkit"]);
            expect(sentBodies(fetch)).toEqual([
                expect.objectContaining({
                    records: [expect.objectContaining({ message: "Order 42 is late" })],
                    spans: [spanRecord()],
                }),
            ]);
        },
    );

    it.runIf(!onServer)("post to another relay URL when given one, as a page resolves it", async () => {
        const fetch = fetchReturning(204);
        vi.stubGlobal("fetch", fetch);
        const sinks = getAppSinks({ serviceName: "shop-web", otlpEndpoint: () => undefined, relayUrl: "/telemetry" });

        sinks.logs(logRecord());
        await sinks.flush();
        sinks.dispose();

        expect(fetch).toHaveBeenCalledWith("/telemetry", expect.anything());
    });

    it.runIf(onServer)(
        "write records to stdout as JSON lines with logs: stdout, and send only spans as OTLP",
        async () => {
            const output = captureConsole();
            const fetch = fetchReturning(200);
            vi.stubGlobal("fetch", fetch);
            const sinks = getAppSinks({
                serviceName: "shop-web",
                logs: "stdout",
                otlpEndpoint: () => "http://collector:4318",
            });

            sinks.logs(logRecord({ properties: { orderId: 42, "service.name": "forged" } }));
            sinks.spans(spanRecord());
            await sinks.flush();
            sinks.dispose();

            expect(output.stdout().map((line) => JSON.parse(line))).toEqual([
                expect.objectContaining({
                    severity_text: "WARN",
                    body: "Order 42 is late",
                    "service.name": "shop-web",
                }),
            ]);
            expect(output.stderr()).toEqual([]);
            expect(fetch.mock.calls.map(([url]) => url)).toEqual(["http://collector:4318/v1/traces"]);
        },
    );

    it.runIf(onServer)(
        "still write JSON lines with logs: stdout when there is no collector, and send no spans",
        async () => {
            const output = captureConsole();
            const fetch = fetchReturning(200);
            vi.stubGlobal("fetch", fetch);
            const sinks = getAppSinks({ serviceName: "shop-web", logs: "stdout", otlpEndpoint: () => undefined });

            sinks.logs(logRecord());
            sinks.spans(spanRecord());
            await sinks.flush();

            expect(output.stdout()).toHaveLength(1);
            expect(fetch).not.toHaveBeenCalled();
        },
    );

    it.runIf(onServer)(
        "write every record exactly once to stdout, as JSON, with [sinks.console, sinks.logs] and logs: stdout",
        async () => {
            const output = captureConsole();
            vi.stubGlobal("fetch", fetchReturning(200));
            const sinks = getAppSinks({ serviceName: "shop-web", logs: "stdout", otlpEndpoint: () => undefined });
            const telemetry = createTelemetry({
                category: "app",
                sinks: [sinks.console, sinks.logs],
                spans: sinks.spans,
            });

            telemetry.logger.debug("Cache warmed in {Ms} ms", { Ms: 12 });
            telemetry.logger.info("Order {OrderId} placed", { OrderId: 1 });
            telemetry.logger.warn("Order {OrderId} is late", { OrderId: 2 });
            telemetry.logger.error("Could not charge {OrderId}", new Error("card\ndeclined"), { OrderId: 3 });
            await telemetry.flush();

            const lines = output.stdout();
            expect(lines.map((line) => JSON.parse(line).body)).toEqual([
                "Cache warmed in 12 ms",
                "Order 1 placed",
                "Order 2 is late",
                "Could not charge 3",
            ]);
            expect(output.stderr()).toEqual([]);
        },
    );

    it.runIf(onServer)("give a readable console sink on a server that sends its records as OTLP", async () => {
        const output = captureConsole();
        vi.stubGlobal("fetch", fetchReturning(200));
        const sinks = getAppSinks({ serviceName: "shop-web", otlpEndpoint: () => undefined });

        sinks.console(logRecord({ level: "info" }));

        expect(output.stdout()).toEqual([expect.stringMatching(/INFO\s+\[app\.orders\] Order 42 is late/)]);
    });

    it.runIf(!onServer)(
        "give the default console layout and post to the relay in a browser, whatever logs says",
        async () => {
            const output = captureConsole();
            const fetch = fetchReturning(204);
            vi.stubGlobal("fetch", fetch);
            const sinks = getAppSinks({ serviceName: "shop-web", logs: "stdout", otlpEndpoint: () => undefined });

            sinks.console(logRecord());
            sinks.logs(logRecord());
            await sinks.flush();
            sinks.dispose();

            // The properties stay an object of their own, which developer tools keep expandable.
            expect(output.calls()).toEqual([expect.arrayContaining([{ orderId: 42 }])]);
            expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/logkit"]);
        },
    );
});
