import { expect, test } from "@playwright/test";
import type { APIRequestContext, Page } from "@playwright/test";

interface ReceivedRecord {
    level: string;
    category: string[];
    template: string;
    message: string;
    properties: Record<string, unknown>;
    traceId?: string;
    spanId?: string;
    context: Record<string, unknown>;
    server: { tenant: string; user: string };
}

interface Received {
    records: ReceivedRecord[];
    traceparents: { traceparent: string | null; status: number }[];
}

const relay = "http://127.0.0.1:8787";

async function received(request: APIRequestContext): Promise<Received> {
    const response = await request.get(`${relay}/api/received`);
    return response.json();
}

async function recordsWhere(
    request: APIRequestContext,
    matches: (record: ReceivedRecord) => boolean,
): Promise<ReceivedRecord[]> {
    const { records } = await received(request);
    return records.filter(matches);
}

async function click(page: Page, name: string): Promise<void> {
    await page.getByRole("button", { name, exact: true }).click();
}

function isUncaughtError(record: ReceivedRecord): boolean {
    return record.template === "Uncaught error: {message}";
}

function isUnhandledRejection(record: ReceivedRecord): boolean {
    return record.template === "Unhandled promise rejection: {message}";
}

function isSuppressedSummary(record: ReceivedRecord): boolean {
    return record.template.startsWith("Suppressed {count} errors");
}

function isFailedRequest(record: ReceivedRecord): boolean {
    return record.category[0] === "fetch";
}

function isFromPlayground(record: ReceivedRecord): boolean {
    return record.category[0] === "playground";
}

test.beforeEach(async ({ page, request }) => {
    await request.delete(`${relay}/api/received`);
    await page.goto("/");
    await expect(page.locator("#received-summary")).toContainText("0 records");
});

test("a warning arrives with its structured fields, template, batch context and server-stamped identity", async ({
    page,
    request,
}) => {
    await click(page, "Log warning with fields");
    await click(page, "Flush now");

    await expect.poll(() => recordsWhere(request, (record) => record.level === "warning")).toHaveLength(1);
    const [record] = await recordsWhere(request, (candidate) => candidate.level === "warning");
    expect(record).toMatchObject({
        category: ["playground"],
        template: "Order {orderId} is {minutesLate} minutes late",
        message: "Order 1042 is 17 minutes late",
        properties: {
            orderId: 1042,
            minutesLate: 17,
            customer: { id: "c-7", tier: "gold" },
            tags: ["late", "priority"],
        },
        context: { release: "playground-dev", page: "/" },
        server: { tenant: "demo-tenant", user: "demo-user" },
    });
    await expect(page.locator("#received")).toContainText("Order 1042 is 17 minutes late");
});

test("an uncaught error arrives with its stack", async ({ page, request }) => {
    await click(page, "Throw uncaught error");

    await expect.poll(() => recordsWhere(request, isUncaughtError)).toHaveLength(1);
    const [record] = await recordsWhere(request, isUncaughtError);
    expect(record).toMatchObject({
        level: "error",
        category: ["unhandled"],
        properties: {
            line: expect.any(Number),
            source: expect.stringContaining("main.ts"),
            error: { name: "Error", message: "Playground uncaught error", stack: expect.stringContaining("main.ts") },
        },
    });
});

test("an unhandled promise rejection arrives with its stack", async ({ page, request }) => {
    await click(page, "Reject a promise");

    await expect.poll(() => recordsWhere(request, isUnhandledRejection)).toHaveLength(1);
    const [record] = await recordsWhere(request, isUnhandledRejection);
    expect(record).toMatchObject({
        level: "error",
        message: "Unhandled promise rejection: Playground unhandled rejection",
        properties: {
            error: { message: "Playground unhandled rejection", stack: expect.stringContaining("main.ts") },
        },
    });
});

test("an error burst is cut off at the limit and summarized", async ({ page, request }) => {
    await click(page, "Error burst");

    await expect.poll(() => recordsWhere(request, isSuppressedSummary), { timeout: 20_000 }).toHaveLength(1);
    const [suppressed] = await recordsWhere(request, isSuppressedSummary);
    expect(suppressed?.properties.count).toBe(15);
    const burst = await recordsWhere(request, (record) => record.message.includes("Burst error"));
    expect(burst).toHaveLength(10);
});

test("a failed traced fetch logs a warning with the trace id the server saw, and no query string", async ({
    page,
    request,
}) => {
    for (const expectedStatus of [200, 200, 500]) {
        const answered = page.waitForResponse((response) => response.url().includes("/api/work"));
        await click(page, "Call /api/work");
        expect((await answered).status()).toBe(expectedStatus);
    }

    await expect.poll(() => recordsWhere(request, isFailedRequest)).toHaveLength(1);
    const [record] = await recordsWhere(request, isFailedRequest);
    const { traceparents } = await received(request);
    const failed = traceparents.find((seen) => seen.status === 500);

    expect(traceparents.every((seen) => seen.traceparent !== null)).toBe(true);
    expect(failed?.traceparent).toBe(`00-${record?.traceId}-${record?.spanId}-01`);
    expect(record).toMatchObject({
        level: "warning",
        properties: { method: "GET", path: "/api/work", status: 500 },
    });
    expect(JSON.stringify(record)).not.toContain("not-for-the-logs");
});

test("debug records stay in the browser until verbose logging is turned on", async ({ page, request }) => {
    await click(page, "Log debug");
    await click(page, "Log warning");
    await click(page, "Flush now");
    await expect.poll(() => recordsWhere(request, isFromPlayground)).toHaveLength(1);
    expect((await recordsWhere(request, isFromPlayground)).map((record) => record.level)).toEqual(["warning"]);

    await click(page, "Verbose logging");
    await click(page, "Log debug");
    await click(page, "Flush now");
    await expect
        .poll(async () => (await recordsWhere(request, isFromPlayground)).map((record) => record.level))
        .toEqual(["warning", "debug"]);
});

test("records still queued are delivered when the page is left", async ({ page, request }) => {
    await click(page, "Log error");
    await page.goto("about:blank");

    await expect.poll(() => recordsWhere(request, (record) => record.level === "error")).toHaveLength(1);
});
