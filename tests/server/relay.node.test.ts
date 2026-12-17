import { describe, expect, it, vi } from "vitest";
import { getHttpSinks } from "../../src/index.js";
import { createRelayHandler } from "../../src/server.js";
import type { RelayHandlerOptions } from "../../src/server.js";
import { fetchReturning, logRecord, sentBodies, spanRecord, streamedPost } from "../helpers.js";

const record = {
    timestamp: 1_700_000_000_000,
    level: "warn",
    category: ["app", "orders"],
    template: "Order {orderId} is late",
    message: "Order 42 is late",
    properties: { orderId: 42, tenant: "forged" },
};
const logBatch = { context: { release: "1.2.3" }, dropped: 0, records: [record] };

function post(body: BodyInit, headers: Record<string, string> = { "Content-Type": "application/json" }): Request {
    return new Request("https://app.example/api/logkit", { method: "POST", headers, body });
}

function forwarding(options: Partial<RelayHandlerOptions> = {}): {
    relay: ReturnType<typeof createRelayHandler>;
    fetch: ReturnType<typeof fetchReturning>;
    deliveries: Promise<void>[];
    errors: unknown[];
} {
    const fetch = fetchReturning(200);
    const deliveries: Promise<void>[] = [];
    const errors: unknown[] = [];
    const relay = createRelayHandler({
        otlpEndpoint: "http://collector:4318/",
        resource: { "service.name": "shop-browser" },
        identify: () => ({ tenant: "acme" }),
        fetch,
        waitUntil: (delivery) => deliveries.push(delivery),
        onError: (error) => errors.push(error),
        ...options,
    });
    return { relay, fetch, deliveries, errors };
}

describe("relay handler", () => {
    it("answers 204 and forwards a log batch to the collector's /v1/logs with the server's attributes", async () => {
        const { relay, fetch, deliveries, errors } = forwarding({ headers: () => ({ Authorization: "Bearer key" }) });

        const response = await relay(post(JSON.stringify(logBatch)));
        await Promise.all(deliveries);

        expect(response.status).toBe(204);
        expect(fetch).toHaveBeenCalledWith(
            "http://collector:4318/v1/logs",
            expect.objectContaining({
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: "Bearer key" },
            }),
        );
        const [sent] = sentBodies(fetch);
        expect(sent).toMatchObject({
            resourceLogs: [
                { resource: { attributes: [{ key: "service.name", value: { stringValue: "shop-browser" } }] } },
            ],
        });
        expect(JSON.stringify(sent)).toContain('{"key":"tenant","value":{"stringValue":"acme"}}');
        expect(JSON.stringify(sent)).toContain('{"key":"client.tenant","value":{"stringValue":"forged"}}');
        expect(errors).toEqual([]);
    });

    it("forwards a span batch to /v1/traces and leaves out a span attribute the server stamps", async () => {
        const { relay, fetch, deliveries } = forwarding();
        const span = spanRecord({ startTime: Date.now() - 50, endTime: Date.now(), attributes: { tenant: "forged" } });

        const response = await relay(post(JSON.stringify({ context: {}, dropped: 0, spans: [span] })));
        await Promise.all(deliveries);

        expect(response.status).toBe(204);
        expect(fetch.mock.calls[0]?.[0]).toBe("http://collector:4318/v1/traces");
        const sent = JSON.stringify(sentBodies(fetch)[0]);
        expect(sent).toContain('{"key":"tenant","value":{"stringValue":"acme"}}');
        expect(sent).not.toContain("forged");
    });

    it("accepts the text/plain body of a beacon", async () => {
        const { relay, fetch, deliveries } = forwarding();

        const response = await relay(post(JSON.stringify(logBatch), { "Content-Type": "text/plain;charset=UTF-8" }));
        await Promise.all(deliveries);

        expect(response.status).toBe(204);
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("answers 204 to an empty batch without calling the collector", async () => {
        const { relay, fetch, deliveries } = forwarding();

        const response = await relay(post(JSON.stringify({ records: [] })));
        await Promise.all(deliveries);

        expect(response.status).toBe(204);
        expect(fetch).not.toHaveBeenCalled();
    });

    it("forwards the browser's dropped count and its own rejected count as one warning record", async () => {
        const { relay, fetch, deliveries } = forwarding();

        await relay(post(JSON.stringify({ dropped: 3, records: [record, { level: "fatal" }] })));
        await relay(post(JSON.stringify({ dropped: 2, spans: [] })));
        await Promise.all(deliveries);

        expect(fetch.mock.calls.map(([url]) => url)).toEqual([
            "http://collector:4318/v1/logs",
            "http://collector:4318/v1/logs",
            "http://collector:4318/v1/logs",
        ]);
        const [, logsNotice, spansNotice] = sentBodies(fetch).map((body) => JSON.stringify(body));
        expect(logsNotice).toContain("Browser dropped 3 logs and the relay rejected 1");
        expect(logsNotice).toContain('{"key":"tenant","value":{"stringValue":"acme"}}');
        expect(spansNotice).toContain("Browser dropped 2 spans and the relay rejected 0");
    });

    it("answers 405 to another method and 415 to another content type", async () => {
        const { relay } = forwarding();

        const get = await relay(new Request("https://app.example/api/logkit"));
        const png = await relay(post("{}", { "Content-Type": "image/png" }));
        const none = await relay(new Request("https://app.example/api/logkit", { method: "POST" }));

        expect(get.status).toBe(405);
        expect(get.headers.get("Allow")).toBe("POST");
        expect(png.status).toBe(415);
        expect(none.status).toBe(415);
    });

    it("answers 401 when identify returns undefined, before the body is read", async () => {
        const { relay, fetch } = forwarding({ identify: async () => undefined });
        const request = post(JSON.stringify(logBatch));

        const response = await relay(request);

        expect(response.status).toBe(401);
        expect(request.bodyUsed).toBe(false);
        expect(fetch).not.toHaveBeenCalled();
    });

    it.each([
        [null],
        [false],
        [0],
        [""],
        ["user"],
        [["tenant"]],
        [new Date(0)],
        [Object.create({ status: 200, headers: {} })],
    ])("answers 401 and forwards nothing when identify returns %j instead of attributes", async (identity) => {
        const { relay, fetch, deliveries } = forwarding({ identify: () => Reflect.get({ identity }, "identity") });

        const response = await relay(post(JSON.stringify(logBatch)));
        await Promise.all(deliveries);

        expect(response.status).toBe(401);
        expect(fetch).not.toHaveBeenCalled();
    });

    it("answers 204 and reports when waitUntil throws", async () => {
        const failure = new Error("outside a request scope");
        const { relay, fetch, errors } = forwarding({
            waitUntil: () => {
                throw failure;
            },
        });

        const response = await relay(post(JSON.stringify(logBatch)));
        await new Promise((resolve) => setTimeout(resolve, 5));

        expect(response.status).toBe(204);
        expect(errors).toEqual([failure]);
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("keeps its own counts when identify returns attributes of the same names", async () => {
        const { relay, fetch, deliveries } = forwarding({ identify: () => ({ dropped: 99, kind: "forged" }) });

        await relay(post(JSON.stringify({ dropped: 3, records: [] })));
        await Promise.all(deliveries);

        const notice = JSON.stringify(sentBodies(fetch)[0]);
        expect(notice).toContain('{"key":"dropped","value":{"intValue":"3"}}');
        expect(notice).toContain('{"key":"kind","value":{"stringValue":"logs"}}');
        expect(notice).not.toContain("forged");
    });

    it("answers with the response identify returns", async () => {
        const { relay } = forwarding({ identify: () => new Response(null, { status: 429 }) });

        expect((await relay(post(JSON.stringify(logBatch)))).status).toBe(429);
    });

    it("answers 500 and reports when identify throws", async () => {
        const failure = new Error("session store is down");
        const { relay, errors } = forwarding({
            identify: () => {
                throw failure;
            },
        });

        expect((await relay(post(JSON.stringify(logBatch)))).status).toBe(500);
        expect(errors).toEqual([failure]);
    });

    it("answers 400 with the parse error to malformed JSON, to a body that is not a batch and to too many records", async () => {
        const { relay, fetch } = forwarding({ limits: { logs: { maxRecords: 1 } } });

        const malformed = await relay(post('{"records":'));
        const notBatch = await relay(post('{"records":"none"}'));
        const tooMany = await relay(post(JSON.stringify({ records: [record, record] })));

        expect(malformed.status).toBe(400);
        expect(await malformed.json()).toEqual({ code: "invalid_json", message: "body is not valid JSON" });
        expect(notBatch.status).toBe(400);
        expect(await notBatch.json()).toMatchObject({ code: "invalid_batch" });
        expect(tooMany.status).toBe(400);
        expect(await tooMany.json()).toMatchObject({ code: "too_many_records" });
        expect(fetch).not.toHaveBeenCalled();
    });

    it("answers 413 from Content-Length without reading the body", async () => {
        const { relay } = forwarding({ maxBodyBytes: 100 });
        const request = post("x".repeat(101), { "Content-Type": "application/json", "Content-Length": "101" });

        const response = await relay(request);

        expect(response.status).toBe(413);
        expect(request.bodyUsed).toBe(false);
    });

    it("answers 413 to a streamed body as soon as it passes the cap, while the upload is still open", async () => {
        const { relay } = forwarding({ maxBodyBytes: 1000 });
        let pulled = 0;
        let cancelled = false;
        const endless = new ReadableStream<Uint8Array>({
            pull(controller) {
                pulled++;
                controller.enqueue(new Uint8Array(400));
            },
            cancel() {
                cancelled = true;
            },
        });
        const request = new Request("https://app.example/api/logkit", streamedPost(endless));

        const response = await relay(request);

        expect(response.status).toBe(413);
        expect(pulled).toBeLessThan(10);
        expect(cancelled).toBe(true);
    });

    it("answers 204 before the collector has answered and resolves the delivery promise afterwards", async () => {
        const answers: ((response: Response) => void)[] = [];
        const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise<Response>((resolve) => answers.push(resolve)));
        const { relay, deliveries } = forwarding({ fetch });
        let delivered = false;

        const response = await relay(post(JSON.stringify(logBatch)));
        void deliveries[0]?.then(() => (delivered = true));
        await new Promise((resolve) => setTimeout(resolve, 5));

        expect(response.status).toBe(204);
        expect(delivered).toBe(false);
        answers[0]?.(new Response(null, { status: 200 }));
        await deliveries[0];
        expect(delivered).toBe(true);
    });

    it("gives the delivery to a waitUntil on the second argument instead of the option", async () => {
        const { relay, deliveries } = forwarding();
        const platform = {
            waited: [] as Promise<unknown>[],
            waitUntil(delivery: Promise<unknown>): void {
                this.waited.push(delivery);
            },
        };

        await relay(post(JSON.stringify(logBatch)), platform);
        await relay(post(JSON.stringify(logBatch)), { params: {} });

        expect(platform.waited).toHaveLength(1);
        expect(deliveries).toHaveLength(1);
    });

    it("reports a collector that answers with an error, and still answers 204", async () => {
        const { relay, deliveries, errors } = forwarding({ fetch: fetchReturning(503) });

        const response = await relay(post(JSON.stringify(logBatch)));
        await Promise.all(deliveries);

        expect(response.status).toBe(204);
        expect(String(errors[0])).toContain("the collector answered 503");
    });

    it("reports a collector that cannot be reached", async () => {
        const failure = new TypeError("fetch failed");
        const { relay, deliveries, errors } = forwarding({ fetch: vi.fn<typeof fetch>().mockRejectedValue(failure) });

        await relay(post(JSON.stringify(logBatch)));
        await Promise.all(deliveries);

        expect(errors).toEqual([failure]);
    });

    it("gives up on a collector that does not answer within timeoutMs and reports it", async () => {
        const fetch = vi.fn<typeof globalThis.fetch>(
            (_url, init) =>
                new Promise<Response>((_resolve, reject) => {
                    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
                }),
        );
        const { relay, deliveries, errors } = forwarding({ fetch, timeoutMs: 10 });

        await relay(post(JSON.stringify(logBatch)));
        await Promise.all(deliveries);

        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatchObject({ name: "TimeoutError" });
    });

    it("hands the validated batch to onLogs and onSpans instead of a collector", async () => {
        const onLogs = vi.fn<NonNullable<RelayHandlerOptions["onLogs"]>>();
        const onSpans = vi.fn<NonNullable<RelayHandlerOptions["onSpans"]>>();
        const relay = createRelayHandler({ identify: () => ({ tenant: "acme" }), onLogs, onSpans });
        const span = spanRecord({ startTime: Date.now() - 50, endTime: Date.now() });
        const request = post(JSON.stringify({ records: [record, { level: "fatal" }] }));

        const logs = await relay(request);
        const spans = await relay(post(JSON.stringify({ spans: [span] })));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(logs.status).toBe(204);
        expect(spans.status).toBe(204);
        expect(onLogs).toHaveBeenCalledWith(
            { context: {}, dropped: 0, records: [record] },
            { attributes: { tenant: "acme" }, rejected: 1, request },
        );
        expect(onSpans.mock.calls[0]?.[0]).toEqual({ context: {}, dropped: 0, spans: [span] });
    });

    it("reports a callback that throws, and answers 400 to a kind that has neither a callback nor a collector", async () => {
        const failure = new Error("store is down");
        const errors: unknown[] = [];
        const relay = createRelayHandler({
            identify: () => ({}),
            onLogs: () => {
                throw failure;
            },
            onError: (error) => errors.push(error),
        });

        const logs = await relay(post(JSON.stringify(logBatch)));
        const spans = await relay(post(JSON.stringify({ spans: [] })));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(logs.status).toBe(204);
        expect(errors).toEqual([failure]);
        expect(spans.status).toBe(400);
        expect(await spans.json()).toEqual({ code: "invalid_batch", message: "spans are not accepted here" });
    });

    it("forwards a body that holds records and spans to /v1/logs and to /v1/traces", async () => {
        const { relay, fetch, deliveries, errors } = forwarding();
        const span = spanRecord({ startTime: Date.now() - 50, endTime: Date.now() });

        const response = await relay(post(JSON.stringify({ ...logBatch, spans: [span] })));
        await Promise.all(deliveries);

        expect(response.status).toBe(204);
        expect(fetch.mock.calls.map(([url]) => url)).toEqual([
            "http://collector:4318/v1/logs",
            "http://collector:4318/v1/traces",
        ]);
        expect(JSON.stringify(sentBodies(fetch)[0])).toContain("Order 42 is late");
        expect(JSON.stringify(sentBodies(fetch)[1])).toContain(span.spanId);
        expect(errors).toEqual([]);
    });

    it("gives the dropped count of a body with both kinds to the records", async () => {
        const onLogs = vi.fn<NonNullable<RelayHandlerOptions["onLogs"]>>();
        const onSpans = vi.fn<NonNullable<RelayHandlerOptions["onSpans"]>>();
        const relay = createRelayHandler({ identify: () => ({}), onLogs, onSpans });
        const span = spanRecord({ startTime: Date.now() - 50, endTime: Date.now() });

        await relay(post(JSON.stringify({ dropped: 3, records: [record], spans: [span, { name: "broken" }] })));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(onLogs.mock.calls[0]?.[0]).toEqual({ context: {}, dropped: 3, records: [record] });
        expect(onLogs.mock.calls[0]?.[1]).toMatchObject({ rejected: 0 });
        expect(onSpans.mock.calls[0]?.[0]).toEqual({ context: {}, dropped: 0, spans: [span] });
        expect(onSpans.mock.calls[0]?.[1]).toMatchObject({ rejected: 1 });
    });

    it("still delivers the spans of a body when its records cannot be delivered, and reports the failure", async () => {
        const failure = new Error("store is down");
        const errors: unknown[] = [];
        const onSpans = vi.fn<NonNullable<RelayHandlerOptions["onSpans"]>>();
        const relay = createRelayHandler({
            identify: () => ({}),
            onLogs: () => {
                throw failure;
            },
            onSpans,
            onError: (error) => errors.push(error),
        });
        const span = spanRecord({ startTime: Date.now() - 50, endTime: Date.now() });

        const response = await relay(post(JSON.stringify({ records: [record], spans: [span] })));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(response.status).toBe(204);
        expect(onSpans).toHaveBeenCalledTimes(1);
        expect(errors).toEqual([failure]);
    });

    it("answers 400 to a body with both kinds when one of them is invalid or not accepted, and delivers neither", async () => {
        const onLogs = vi.fn<NonNullable<RelayHandlerOptions["onLogs"]>>();
        const logsOnly = createRelayHandler({ identify: () => ({}), onLogs });
        const { relay, fetch, deliveries } = forwarding();

        const notAccepted = await logsOnly(post(JSON.stringify({ records: [record], spans: [] })));
        const invalid = await relay(post(JSON.stringify({ records: [record], spans: "none" })));
        await Promise.all(deliveries);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(notAccepted.status).toBe(400);
        expect(await notAccepted.json()).toEqual({ code: "invalid_batch", message: "spans are not accepted here" });
        expect(invalid.status).toBe(400);
        expect(await invalid.json()).toEqual({ code: "invalid_batch", message: "spans is not an array" });
        expect(onLogs).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });

    it("delivers both kinds that getHttpSinks posted in one body, and the dropped count with the records", async () => {
        const onLogs = vi.fn<NonNullable<RelayHandlerOptions["onLogs"]>>();
        const { relay, fetch, deliveries } = forwarding({ onLogs });
        const requests: Request[] = [];
        const sinks = getHttpSinks({
            url: "https://app.example/api/logkit",
            maxQueueSize: 2,
            fetch: async (input, init) => {
                const request = new Request(input, init);
                requests.push(request.clone());
                return relay(request);
            },
        });
        const span = spanRecord({ startTime: Date.now() - 50, endTime: Date.now() });

        sinks.logs(logRecord({ message: "lost" }));
        sinks.logs(logRecord());
        sinks.spans(span);
        await sinks.flush();
        sinks.dispose();
        await Promise.all(deliveries);

        expect(requests).toHaveLength(1);
        expect(onLogs).toHaveBeenCalledTimes(1);
        expect(onLogs.mock.calls[0]?.[0]).toMatchObject({ dropped: 1, records: [{ message: "Order 42 is late" }] });
        expect(fetch.mock.calls.map(([url]) => url)).toEqual(["http://collector:4318/v1/traces"]);
        expect(JSON.stringify(sentBodies(fetch)[0])).toContain(span.spanId);
    });

    it("uses a callback for its kind and the collector for the other", async () => {
        const onLogs = vi.fn<NonNullable<RelayHandlerOptions["onLogs"]>>();
        const { relay, fetch, deliveries } = forwarding({ onLogs });
        const span = spanRecord({ startTime: Date.now() - 50, endTime: Date.now() });

        await relay(post(JSON.stringify(logBatch)));
        await relay(post(JSON.stringify({ spans: [span] })));
        await Promise.all(deliveries);

        expect(onLogs).toHaveBeenCalledTimes(1);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch.mock.calls[0]?.[0]).toBe("http://collector:4318/v1/traces");
    });
});
