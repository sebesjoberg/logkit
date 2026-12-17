import { vi } from "vitest";
import type { Mock } from "vitest";
import { createLogger, getMemorySink } from "../src/index.js";
import type { LogRecord, LoggerOptions, RootLogger, SpanRecord } from "../src/index.js";
import { renderTemplate } from "../src/core/render.js";

export function captureLogger(options: Partial<LoggerOptions> = {}): {
    logger: RootLogger;
    records: readonly LogRecord[];
} {
    const sink = getMemorySink();
    const logger = createLogger({ sinks: [sink], ...options });
    return { logger, records: sink.records };
}

export function logRecord(overrides: Partial<LogRecord> = {}): LogRecord {
    const template = overrides.template ?? "Order {orderId} is late";
    const properties = overrides.properties ?? { orderId: 42 };
    return {
        category: ["app", "orders"],
        level: "warn",
        template,
        message: renderTemplate(template, properties),
        timestamp: 1_700_000_000_000,
        properties,
        ...overrides,
    };
}

export function spanRecord(overrides: Partial<SpanRecord> = {}): SpanRecord {
    return {
        traceId: "0af7651916cd43dd8448eb211c80319c",
        spanId: "b7ad6b7169203331",
        name: "GET",
        kind: "client",
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_000_120.5,
        status: "unset",
        attributes: { "http.request.method": "GET", "http.response.status_code": 200 },
        ...overrides,
    };
}

export type FetchMock = Mock<typeof fetch>;

export function fetchReturning(...statuses: number[]): FetchMock {
    const mock: FetchMock = vi.fn<typeof fetch>();
    for (const status of statuses.slice(0, -1)) mock.mockResolvedValueOnce(new Response(null, { status }));
    const last = statuses.at(-1) ?? 204;
    mock.mockImplementation(async () => new Response(null, { status: last }));
    return mock;
}

function bodyOf(call: Parameters<typeof fetch> | undefined): unknown {
    const body = call?.[1]?.body;
    if (typeof body !== "string") throw new Error("request has no text body");
    return JSON.parse(body);
}

export function sentBodies(mock: FetchMock): unknown[] {
    return mock.mock.calls.map(bodyOf);
}

// A streamed request body needs `duplex`, which the DOM library's RequestInit does not declare.
export function streamedPost(body: ReadableStream<Uint8Array>): RequestInit {
    const init = { method: "POST", headers: { "Content-Type": "application/json" }, body, duplex: "half" };
    return init;
}
