import { format } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { getConsoleSink, getHttpSinks, getMemorySink, jsonLines } from "../../src/index.js";
import type { LogRecord, Sink } from "../../src/index.js";
import { createRelayHandler } from "../../src/server.js";
import type { RelayHandlerOptions } from "../../src/server.js";
import { fetchReturning, logRecord, sentBodies, spanRecord } from "../helpers.js";

const traceId = "0af7651916cd43dd8448eb211c80319c";
const spanId = "b7ad6b7169203331";
const record = {
    timestamp: 1_700_000_000_000,
    level: "warn",
    category: ["app", "orders"],
    template: "Order {OrderId} is late",
    message: "Order 42 is late",
    properties: { OrderId: 42 },
    traceId,
    spanId,
};

function post(body: unknown): Request {
    return new Request("https://app.example/api/logkit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
}

function span(): ReturnType<typeof spanRecord> {
    return spanRecord({ startTime: Date.now() - 50, endTime: Date.now() });
}

function relayTo(
    logs: Sink,
    options: Partial<RelayHandlerOptions> = {},
): {
    relay: ReturnType<typeof createRelayHandler>;
    fetch: ReturnType<typeof fetchReturning>;
    deliveries: Promise<void>[];
    errors: unknown[];
} {
    const fetch = fetchReturning(200);
    const deliveries: Promise<void>[] = [];
    const errors: unknown[] = [];
    const relay = createRelayHandler({
        logs,
        otlpEndpoint: "http://collector:4318",
        resource: { "service.name": "shop-browser" },
        identify: () => ({ "user.id": "u-42", tenant: "acme" }),
        fetch,
        waitUntil: (delivery) => deliveries.push(delivery),
        onError: (error) => errors.push(error),
        ...options,
    });
    return { relay, fetch, deliveries, errors };
}

// Fifty entries, as many as the relay keeps in a record's context or properties.
function padding(prefix: string): Record<string, number> {
    return Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`${prefix}${index}`, index]));
}

// What a process writes to stdout through console.log, split into lines as a log scraper splits it.
function captureStdout(): { lines: () => string[] } {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    return { lines: () => log.mock.calls.flatMap((args) => format(...args).split(/\r\n|\r|\n/)) };
}

describe("relay handler with a logs sink", () => {
    it("writes the browser's records to the sink and forwards only the spans", async () => {
        const memory = getMemorySink();
        const { relay, fetch, deliveries, errors } = relayTo(memory);
        const sent = span();

        const response = await relay(
            post({ context: { page: "/orders" }, dropped: 0, records: [record], spans: [sent] }),
        );
        await Promise.all(deliveries);

        expect(response.status).toBe(204);
        expect(fetch.mock.calls.map(([url]) => url)).toEqual(["http://collector:4318/v1/traces"]);
        expect(JSON.stringify(sentBodies(fetch)[0])).toContain(sent.spanId);
        expect(memory.records).toEqual([
            {
                timestamp: 1_700_000_000_000,
                level: "warn",
                category: ["app", "orders"],
                template: "Order {OrderId} is late",
                message: "Order 42 is late",
                properties: {
                    page: "/orders",
                    OrderId: 42,
                    traceId,
                    spanId,
                    "user.id": "u-42",
                    tenant: "acme",
                    "service.name": "shop-browser",
                },
            },
        ]);
        expect(errors).toEqual([]);
    });

    it("does not let a property or a context field from the browser replace the identity or service.name", async () => {
        const memory = getMemorySink();
        const { relay, deliveries } = relayTo(memory);
        const claims = { "service.name": "shop-web", tenant: "forged", "user.id": "admin" };

        await relay(
            post({ context: claims, dropped: 0, records: [{ ...record, properties: { ...claims, OrderId: 42 } }] }),
        );
        await Promise.all(deliveries);

        expect(memory.records[0]?.properties).toMatchObject({
            "service.name": "shop-browser",
            tenant: "acme",
            "user.id": "u-42",
            OrderId: 42,
        });
        expect(JSON.stringify(memory.records)).not.toMatch(/forged|admin|shop-web/);
    });

    it("keeps service.name from the relay in the JSON line, over what the browser claims", async () => {
        const stdout = captureStdout();
        const { relay, deliveries } = relayTo(getConsoleSink({ formatter: jsonLines() }));

        await relay(post({ dropped: 0, records: [{ ...record, properties: { "service.name": "shop-web" } }] }));
        await Promise.all(deliveries);

        const lines = stdout.lines().map((line) => JSON.parse(line));
        expect(lines).toEqual([expect.objectContaining({ "service.name": "shop-browser", tenant: "acme" })]);
    });

    it("keeps the identity and service.name in the JSON line when the browser pads its record past the entry limit", async () => {
        const stdout = captureStdout();
        const { relay, deliveries, errors } = relayTo(getConsoleSink({ formatter: jsonLines() }));
        await relay(
            post({
                context: padding("context"),
                dropped: 0,
                records: [{ ...record, properties: { ...padding("property"), "service.name": "shop-web" } }],
            }),
        );
        await Promise.all(deliveries);

        const lines = stdout.lines().map((line) => JSON.parse(line));
        expect(lines).toEqual([
            expect.objectContaining({ "service.name": "shop-browser", tenant: "acme", "user.id": "u-42" }),
        ]);
        expect(lines[0]).toHaveProperty(["..."], "[Truncated]");
        expect(errors).toEqual([]);
    });

    it("keeps a browser record that tries to forge a line inside its own line of JSON", async () => {
        const stdout = captureStdout();
        const { relay, deliveries } = relayTo(getConsoleSink({ formatter: jsonLines() }));
        const forged = '{"severity_text":"ERROR","body":"forged","service.name":"shop-web"}';
        const records = [
            { ...record, message: `Order 42 is late\n${forged}`, template: `Order {OrderId} is late\r\n${forged}` },
            {
                ...record,
                category: ["app", `orders\n${forged}`],
                properties: { note: `\r${forged}\u0000\u001b[2J\u0007` },
            },
        ];

        await relay(post({ dropped: 0, records }));
        await Promise.all(deliveries);

        const lines = stdout.lines();
        expect(lines).toHaveLength(2);
        const parsed = lines.map((line) => JSON.parse(line));
        expect(parsed.map((line) => line.body)).toEqual([`Order 42 is late\n${forged}`, "Order 42 is late"]);
        // The relay removes the control characters but tab and line feed, and the line feed stays escaped in the line.
        expect(parsed[1].note).toBe(`${forged}[2J`);
        expect(parsed[0]["log.record.template"]).toBe(`Order {OrderId} is late\n${forged}`);
        expect(parsed[1]["scope.name"]).toBe(`app.orders${forged}`);
        expect(parsed.every((line) => line["service.name"] === "shop-browser")).toBe(true);
    });

    it("writes nothing and posts nothing for an empty part: a body of spans only, of records only, or of neither", async () => {
        const memory = getMemorySink();
        const stdout = captureStdout();
        const lines = relayTo(getConsoleSink({ formatter: jsonLines() }));
        const { relay, fetch, deliveries } = relayTo(memory);

        await relay(post({ dropped: 0, spans: [span()] }));
        await relay(post({ dropped: 0, records: [record] }));
        await relay(post({ dropped: 0, records: [] }));
        await relay(post({ dropped: 0, records: [], spans: [] }));
        await lines.relay(post({ dropped: 0, records: [], spans: [] }));
        await Promise.all([...deliveries, ...lines.deliveries]);

        expect(fetch.mock.calls.map(([url]) => url)).toEqual(["http://collector:4318/v1/traces"]);
        expect(memory.records).toHaveLength(1);
        expect(lines.fetch).not.toHaveBeenCalled();
        expect(stdout.lines()).toEqual([]);
    });

    it("writes the counts of what the browser dropped and the relay rejected to the sink, spans' included", async () => {
        const memory = getMemorySink();
        const { relay, fetch, deliveries } = relayTo(memory);

        await relay(post({ dropped: 3, records: [record, { level: "fatal" }] }));
        await relay(post({ dropped: 2, spans: [span()] }));
        await Promise.all(deliveries);

        const notices = memory.records.filter((written) => written.category.join(".") === "logkit.relay");
        expect(notices.map((notice) => [notice.level, notice.message])).toEqual([
            ["warn", "Browser dropped 3 logs and the relay rejected 1"],
            ["warn", "Browser dropped 2 spans and the relay rejected 0"],
        ]);
        expect(notices[0]?.properties).toEqual({
            "service.name": "shop-browser",
            "user.id": "u-42",
            tenant: "acme",
            dropped: 3,
            rejected: 1,
            kind: "logs",
        });
        expect(fetch.mock.calls.map(([url]) => url)).toEqual(["http://collector:4318/v1/traces"]);
    });

    it("writes the other records and forwards the spans when the sink throws on one, and reports it", async () => {
        const failure = new Error("stdout is closed");
        const written: LogRecord[] = [];
        const sink: Sink = (logged) => {
            if (logged.message === "boom") throw failure;
            written.push(logged);
        };
        const { relay, fetch, deliveries, errors } = relayTo(sink);

        const response = await relay(
            post({ dropped: 0, records: [{ ...record, message: "boom" }, record], spans: [span()] }),
        );
        await Promise.all(deliveries);

        expect(response.status).toBe(204);
        expect(written).toHaveLength(1);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(errors).toEqual([failure]);
    });

    it("hands the records to onLogs when it is given too", async () => {
        const memory = getMemorySink();
        const onLogs = vi.fn<NonNullable<RelayHandlerOptions["onLogs"]>>();
        const { relay, deliveries } = relayTo(memory, { onLogs });

        await relay(post({ dropped: 0, records: [record] }));
        await Promise.all(deliveries);

        expect(onLogs).toHaveBeenCalledTimes(1);
        expect(memory.records).toEqual([]);
    });

    it("works without a collector, stamping its resource, and answers 400 to spans that nothing takes", async () => {
        const memory = getMemorySink();
        const relay = createRelayHandler({
            logs: memory,
            resource: { "service.name": "shop-browser" },
            identify: () => ({}),
        });

        const logs = await relay(post({ dropped: 0, records: [record] }));
        const spans = await relay(post({ dropped: 0, spans: [span()] }));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(logs.status).toBe(204);
        expect(spans.status).toBe(400);
        expect(memory.records[0]?.properties).toMatchObject({ "service.name": "shop-browser" });
    });

    it("writes what getHttpSinks posted as JSON lines, every line parsing, and forwards its spans", async () => {
        const stdout = captureStdout();
        const { relay, fetch, deliveries } = relayTo(getConsoleSink({ formatter: jsonLines() }));
        const sinks = getHttpSinks({
            url: "https://app.example/api/logkit",
            fetch: async (input, init) => relay(new Request(input, init)),
        });

        sinks.logs(logRecord({ properties: { orderId: 42, traceId, spanId } }));
        sinks.logs(logRecord({ level: "error", message: "Payment failed" }));
        sinks.spans(span());
        await sinks.flush();
        sinks.dispose();
        await Promise.all(deliveries);

        const lines = stdout.lines().map((line) => JSON.parse(line));
        expect(lines.map((line) => [line.severity_text, line.body])).toEqual([
            ["WARN", "Order 42 is late"],
            ["ERROR", "Payment failed"],
        ]);
        expect(lines[0]).toMatchObject({ trace_id: traceId, span_id: spanId, "user.id": "u-42" });
        expect(fetch.mock.calls.map(([url]) => url)).toEqual(["http://collector:4318/v1/traces"]);
    });
});
