import { configure } from "@logtape/logtape";
import type { LogRecord } from "@logtape/logtape";
import { vi } from "vitest";
import type { Mock } from "vitest";

export async function captureLogs(): Promise<LogRecord[]> {
    const records: LogRecord[] = [];
    await configure({
        reset: true,
        sinks: { capture: (record) => records.push(record) },
        loggers: [
            { category: [], sinks: ["capture"], lowestLevel: "trace" },
            { category: ["logtape", "meta"], sinks: [], parentSinks: "override", lowestLevel: "fatal" },
        ],
    });
    return records;
}

export function logRecord(overrides: Partial<LogRecord> = {}): LogRecord {
    return {
        category: ["app", "orders"],
        level: "warning",
        message: ["Order ", 42, " is late"],
        rawMessage: "Order {orderId} is late",
        timestamp: 1_700_000_000_000,
        properties: { orderId: 42 },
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
