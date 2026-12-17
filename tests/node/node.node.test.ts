import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { connect } from "node:net";
import { createLogContext, toNodeHandler, traceProperties } from "../../src/node.js";
import { createRelayHandler } from "../../src/server.js";
import { describe, expect, it, vi } from "vitest";
import { captureLogger, streamedPost } from "../helpers.js";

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

async function listen(
    listener: (request: IncomingMessage, response: ServerResponse) => unknown,
): Promise<{ port: number; close: () => void }> {
    const server = createServer((request, response) => void listener(request, response));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("server has no port");
    return { port: address.port, close: () => server.closeAllConnections() ?? server.close() };
}

// Writes `head` and then `repeated` for as long as the server takes it, and collects what comes back.
function raw(port: number, head: string, repeated?: string): Promise<{ text: string; closedByServer: boolean }> {
    return new Promise((resolve) => {
        const socket = connect(port, "127.0.0.1");
        let text = "";
        let timer: ReturnType<typeof setInterval> | undefined;
        const giveUp = setTimeout(() => {
            clearInterval(timer);
            socket.destroy();
            resolve({ text, closedByServer: false });
        }, 4000);
        socket.on("data", (chunk) => (text += String(chunk)));
        socket.on("error", () => {});
        socket.on("close", () => {
            clearInterval(timer);
            clearTimeout(giveUp);
            resolve({ text, closedByServer: true });
        });
        socket.write(head);
        if (repeated !== undefined) timer = setInterval(() => socket.write(repeated), 5);
    });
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

    it("answers 400 to a Host it cannot parse and 405 to a method a Request cannot have, and keeps serving", async () => {
        const { port, close } = await listen(toNodeHandler(async () => new Response("ok")));

        const badHost = await raw(port, "POST /api/logkit HTTP/1.1\r\nHost: ]\r\nContent-Length: 0\r\n\r\n");
        const trace = await raw(port, "TRACE /api/logkit HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n");
        const doubleSlash = await raw(port, "GET // HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n");
        close();

        expect(badHost.text).toMatch(/^HTTP\/1\.1 400 /);
        expect(trace.text).toMatch(/^HTTP\/1\.1 405 /);
        expect(doubleSlash.text).toMatch(/^HTTP\/1\.1 200 /);
    });

    it("does not read an upload the handler refused, and closes the connection when it goes on", async () => {
        let accepted = 0;
        const adapted = toNodeHandler(async () => new Response(null, { status: 401 }));
        const { port, close } = await listen((request, response) => {
            request.on("data", (chunk: Buffer) => (accepted += chunk.byteLength));
            return adapted(request, response);
        });

        const result = await raw(
            port,
            "POST /api/logkit HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n",
            "10000\r\n" + "x".repeat(65_536) + "\r\n",
        );
        close();

        expect(result.text).toMatch(/^HTTP\/1\.1 401 /);
        expect(result.closedByServer).toBe(true);
        expect(accepted).toBeLessThan(1_000_000);
    });

    it("serves two requests on one connection when the bodies are read or small", async () => {
        const relay = createRelayHandler({
            identify: (request) => request.headers.has("x-ok") && {},
            onLogs: () => {},
        });
        const { port, close } = await listen(toNodeHandler(relay));
        const body = JSON.stringify({ records: [] });
        const head = `POST /api/logkit HTTP/1.1\r\nHost: a\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n`;

        const result = await raw(port, `${head}\r\n${body}${head}X-Ok: 1\r\nConnection: close\r\n\r\n${body}`);
        close();

        expect(result.text.match(/HTTP\/1\.1 (\d+)/g)).toEqual(["HTTP/1.1 401", "HTTP/1.1 204"]);
    });

    it("answers 500 at once, with the reason, when a body parser has already read the body", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const adapted = toNodeHandler(async (request) => new Response(await request.text()));
        const { port, close } = await listen((request, response) => {
            request.on("end", () => void adapted(request, response));
            request.resume();
        });

        const response = await fetch(`http://127.0.0.1:${port}/api/logkit`, { method: "POST", body: "{}" });
        close();

        expect(response.status).toBe(500);
        expect(await response.text()).toContain("Mount it before any body parser");
        expect(error).toHaveBeenCalledTimes(1);
    });
});
