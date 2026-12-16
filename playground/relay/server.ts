import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { batchToOtlpLogs, parseLogBatch } from "web-logkit/server";
import type { WireBatch, WireRecord } from "web-logkit/server";

interface ReceivedRecord extends WireRecord {
    context: WireBatch["context"];
    server: { tenant: string; user: string; receivedAt: string };
}

interface SeenTraceparent {
    traceparent: string | null;
    status: number;
}

const port = Number(process.env.PORT ?? 8787);
const otlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.replace(/\/+$/, "");
const maxBodyBytes = 256 * 1024;
const maxKept = 200;

// Stands in for what a real backend takes from the authenticated session, never from the request body.
const session = { tenant: "demo-tenant", user: "demo-user" };

let received: ReceivedRecord[] = [];
let traceparents: SeenTraceparent[] = [];
let dropped = 0;
let workRequests = 0;

function sendJson(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    response.end(JSON.stringify(body));
}

function sendEmpty(response: ServerResponse, status: number): void {
    response.writeHead(status);
    response.end();
}

async function readBody(request: IncomingMessage): Promise<string | undefined> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        size += buffer.length;
        if (size > maxBodyBytes) return undefined;
        chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
}

async function postOtlp(path: string, body: unknown): Promise<void> {
    if (otlpEndpoint === undefined) return;
    try {
        const response = await fetch(`${otlpEndpoint}${path}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
        if (!response.ok) console.error(`OTLP export to ${path} answered ${response.status}`);
    } catch (error) {
        console.error(`OTLP export to ${path} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
}

function printRecord(record: ReceivedRecord): void {
    const line = {
        time: new Date(record.timestamp).toISOString(),
        level: record.level,
        category: record.category.join("."),
        message: record.message,
        tenant: record.server.tenant,
        user: record.server.user,
        traceId: record.traceId,
    };
    console.log(JSON.stringify(line));
}

// sendBeacon posts text/plain, so the body is parsed as JSON whatever its declared type.
function acceptsContentType(request: IncomingMessage): boolean {
    const contentType = request.headers["content-type"] ?? "";
    return contentType.startsWith("application/json") || contentType.startsWith("text/plain");
}

async function handleLogs(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!acceptsContentType(request)) {
        sendJson(response, 415, { error: "unsupported content type" });
        return;
    }
    const body = await readBody(request);
    if (body === undefined) {
        sendJson(response, 413, { error: "body too large" });
        return;
    }
    const result = parseLogBatch(body, { maxRecords: 50 });
    if (!result.ok) {
        sendJson(response, 400, { error: result.error });
        return;
    }

    const { batch } = result;
    const receivedAt = new Date().toISOString();
    for (const record of batch.records) {
        const stamped: ReceivedRecord = { ...record, context: batch.context, server: { ...session, receivedAt } };
        received.push(stamped);
        printRecord(stamped);
    }
    received = received.slice(-maxKept);
    dropped += batch.dropped;
    sendEmpty(response, 204);

    await postOtlp(
        "/v1/logs",
        batchToOtlpLogs(batch, {
            resource: { "service.name": "playground-web", "deployment.environment.name": "local" },
            attributes: { tenant: session.tenant, "user.id": session.user },
        }),
    );
}

function parseTraceparentHeader(value: string | null): { traceId: string; parentSpanId: string } | undefined {
    const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(value ?? "");
    const traceId = match?.[1];
    const parentSpanId = match?.[2];
    return traceId === undefined || parentSpanId === undefined ? undefined : { traceId, parentSpanId };
}

function toUnixNano(milliseconds: number): string {
    return `${Math.trunc(milliseconds)}000000`;
}

async function exportWorkSpan(traceparent: string | null, status: number, startedAt: number): Promise<void> {
    const parent = parseTraceparentHeader(traceparent);
    if (parent === undefined) return;
    const span = {
        traceId: parent.traceId,
        spanId: randomBytes(8).toString("hex"),
        parentSpanId: parent.parentSpanId,
        name: "GET /api/work",
        kind: 2,
        startTimeUnixNano: toUnixNano(startedAt),
        endTimeUnixNano: toUnixNano(Date.now()),
        attributes: [
            { key: "http.request.method", value: { stringValue: "GET" } },
            { key: "url.path", value: { stringValue: "/api/work" } },
            { key: "http.response.status_code", value: { intValue: String(status) } },
            { key: "tenant", value: { stringValue: session.tenant } },
        ],
        status: status >= 500 ? { code: 2, message: "simulated failure" } : { code: 1 },
    };
    await postOtlp("/v1/traces", {
        resourceSpans: [
            {
                resource: { attributes: [{ key: "service.name", value: { stringValue: "playground-relay" } }] },
                scopeSpans: [{ scope: { name: "playground-relay" }, spans: [span] }],
            },
        ],
    });
}

async function handleWork(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const startedAt = Date.now();
    const header = request.headers.traceparent;
    const traceparent = typeof header === "string" ? header : null;
    workRequests++;
    // Every third request fails, so the demo and the end-to-end tests see a failure without waiting on chance.
    const status = workRequests % 3 === 0 ? 500 : 200;
    await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 60));

    traceparents.push({ traceparent, status });
    traceparents = traceparents.slice(-maxKept);
    sendJson(response, status, status === 200 ? { result: "done" } : { error: "simulated failure" });
    await exportWorkSpan(traceparent, status, startedAt);
}

async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { pathname } = new URL(request.url ?? "/", "http://relay.invalid");
    const target = `${request.method} ${pathname}`;
    switch (target) {
        case "POST /api/logs":
            await handleLogs(request, response);
            return;
        case "GET /api/work":
            await handleWork(request, response);
            return;
        case "GET /api/received":
            sendJson(response, 200, { records: received, traceparents, dropped });
            return;
        case "DELETE /api/received":
            received = [];
            traceparents = [];
            dropped = 0;
            workRequests = 0;
            sendEmpty(response, 204);
            return;
        case "GET /api/health":
            sendJson(response, 200, { status: "ok" });
            return;
        default:
            sendJson(response, 404, { error: "not found" });
    }
}

const server = createServer((request, response) => {
    route(request, response).catch((error: unknown) => {
        console.error(error);
        if (!response.headersSent) sendJson(response, 500, { error: "internal error" });
    });
});

server.listen(port, "127.0.0.1", () => {
    const forwarding =
        otlpEndpoint === undefined
            ? "not forwarding (OTEL_EXPORTER_OTLP_ENDPOINT is not set)"
            : `forwarding to ${otlpEndpoint}`;
    console.log(`relay listening on http://127.0.0.1:${port}, ${forwarding}`);
});

function shutdown(): void {
    server.close(() => process.exit(0));
    server.closeAllConnections();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
