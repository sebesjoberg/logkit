import { createServer } from "node:http";
import { createLogContext, toNodeHandler, traceProperties } from "../src/node.js";
import { createRelayHandler } from "../src/server.js";
import { describe, expect, it } from "vitest";
import { captureLogger, streamedPost } from "./helpers.js";

const traceId = "0af7651916cd43dd8448eb211c80319c";
const spanId = "b7ad6b7169203331";

describe("log context", () => {
    it("gives every record logged inside run its properties, across awaits and for concurrent runs", async () => {
        const requestContext = createLogContext();
        const { logger, records } = captureLogger({ context: requestContext.get });

        async function handle(request: string): Promise<void> {
            await new Promise((resolve) => setTimeout(resolve, request === "a" ? 5 : 1));
            logger.info("handled {request}", { request });
        }
        await Promise.all([
            requestContext.run({ traceId: "trace-a" }, () => handle("a")),
            requestContext.run({ traceId: "trace-b" }, () => handle("b")),
        ]);
        logger.info("outside");

        expect(records.map((record) => record.properties)).toEqual([
            { traceId: "trace-b", request: "b" },
            { traceId: "trace-a", request: "a" },
            {},
        ]);
    });

    it("merges a nested run onto the outer one and returns what the function returns", () => {
        const context = createLogContext();

        const inner = context.run({ traceId: "t-1", user: "outer" }, () =>
            context.run({ user: "inner", orderId: 7 }, () => context.get()),
        );

        expect(inner).toEqual({ traceId: "t-1", user: "inner", orderId: 7 });
        expect(context.get()).toBeUndefined();
    });
});

describe("trace properties from a traceparent header", () => {
    it("reads the trace id and span id, also from a repeated header", () => {
        expect(traceProperties(`00-${traceId}-${spanId}-01`)).toEqual({ traceId, spanId });
        expect(traceProperties([`00-${traceId}-${spanId}-00`, "ignored"])).toEqual({ traceId, spanId });
    });

    it.each([
        ["a missing header", undefined],
        ["a null header", null],
        ["an invalid header", "not-a-traceparent"],
        ["no values", []],
    ])("gives no properties for %s", (_name, header) => {
        expect(traceProperties(header)).toEqual({});
    });
});

async function serve(handler: (request: Request) => Promise<Response>): Promise<{ url: string; close: () => void }> {
    const server = createServer((request, response) => void toNodeHandler(handler)(request, response));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("server has no port");
    return { url: `http://127.0.0.1:${address.port}/api/logkit?x=1`, close: () => server.close() };
}

describe("toNodeHandler", () => {
    it("passes method, URL, headers and the streamed body to a web handler and writes its response", async () => {
        const seen: string[] = [];
        const { url, close } = await serve(async (request) => {
            seen.push(
                request.method,
                new URL(request.url).pathname,
                request.headers.get("x-token") ?? "",
                await request.text(),
            );
            return Response.json({ ok: true }, { status: 201, headers: { "X-Relay": "yes" } });
        });

        const response = await fetch(url, { method: "POST", headers: { "X-Token": "t" }, body: "hello" });
        close();

        expect(seen).toEqual(["POST", "/api/logkit", "t", "hello"]);
        expect(response.status).toBe(201);
        expect(response.headers.get("x-relay")).toBe("yes");
        expect(await response.json()).toEqual({ ok: true });
    });

    it("answers a relay's 413 while the upload is still open", async () => {
        const relay = createRelayHandler({ identify: () => ({}), onLogs: () => {}, maxBodyBytes: 1000 });
        const { url, close } = await serve(relay);
        const endless = new ReadableStream<Uint8Array>({
            async pull(controller) {
                await new Promise((resolve) => setTimeout(resolve, 2));
                controller.enqueue(new Uint8Array(400));
            },
        });

        const response = await fetch(url, streamedPost(endless));
        close();

        expect(response.status).toBe(413);
    });

    it("answers 500 when the handler rejects", async () => {
        const { url, close } = await serve(() => Promise.reject(new Error("broken")));

        const response = await fetch(url);
        close();

        expect(response.status).toBe(500);
    });
});
