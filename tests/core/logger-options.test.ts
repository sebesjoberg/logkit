import { describe, expect, it, vi } from "vitest";
import { createLogger, getMemorySink } from "../../src/index.js";
import type { LogRecord } from "../../src/index.js";
import { captureLogger } from "../helpers.js";

function messages(records: readonly LogRecord[]): string[] {
    return records.map((record) => record.message);
}

describe("bound properties", () => {
    it("adds the properties given to with() to every record, in the same category", () => {
        const { logger, records } = captureLogger({ category: "app" });

        logger.with({ tenant: "acme" }).info("Order {orderId} saved for {tenant}", { orderId: 7 });

        expect(records).toMatchObject([
            { category: ["app"], message: "Order 7 saved for acme", properties: { tenant: "acme", orderId: 7 } },
        ]);
    });

    it("lets a call-site property win, and a later with() win over an earlier one", () => {
        const { logger, records } = captureLogger();
        const log = logger.with({ tenant: "acme", user: "u-1" }).with({ user: "u-2" });

        log.info("signed in", { tenant: "globex" });

        expect(records[0]?.properties).toEqual({ tenant: "globex", user: "u-2" });
    });

    it("carries over child() in either order and leaves the logger it was called on unchanged", () => {
        const { logger, records } = captureLogger({ category: "app" });
        const failure = new Error("save failed");

        logger.with({ tenant: "acme" }).child("orders").warn("bound, then child");
        logger.child("orders").with({ tenant: "acme" }).error("child, then bound", failure);
        logger.info("unbound");

        expect(records).toMatchObject([
            { category: ["app", "orders"], properties: { tenant: "acme" } },
            { category: ["app", "orders"], properties: { tenant: "acme", error: failure } },
            { category: ["app"], properties: {} },
        ]);
    });

    it("keeps the properties as they were when with() was called", () => {
        const { logger, records } = captureLogger();
        const bound = { tenant: "acme" };
        const log = logger.with(bound);

        bound.tenant = "globex";
        log.info("signed in");

        expect(records[0]?.properties).toEqual({ tenant: "acme" });
    });
});

describe("context provider", () => {
    it("puts the provider's properties below with() and call-site properties", () => {
        const { logger, records } = captureLogger({ context: () => ({ traceId: "t-1", tenant: "ctx", user: "ctx" }) });

        logger.with({ tenant: "bound", user: "bound" }).info("{traceId} {tenant} {user}", { user: "call" });

        expect(records[0]).toMatchObject({
            message: "t-1 bound call",
            properties: { traceId: "t-1", tenant: "bound", user: "call" },
        });
    });

    it("is called once per record that a sink accepts, and not for a filtered record", () => {
        const context = vi.fn<() => Record<string, unknown>>(() => ({ traceId: "t-1" }));
        const logger = createLogger({ minLevel: "warn", context, sinks: [getMemorySink(), getMemorySink()] });

        logger.info("filtered");
        logger.warn("accepted");

        expect(context).toHaveBeenCalledTimes(1);
    });

    it("logs without context when the provider throws or returns nothing", () => {
        const context = vi.fn<() => Record<string, unknown> | undefined>(() => undefined);
        context.mockImplementationOnce(() => {
            throw new Error("no request");
        });
        const { logger, records } = captureLogger({ context });

        logger.info("first", { orderId: 1 });
        logger.info("second", { orderId: 2 });

        expect(records.map((record) => record.properties)).toEqual([{ orderId: 1 }, { orderId: 2 }]);
    });

    it("discards what the provider logs instead of calling it again", () => {
        const sink = getMemorySink();
        const logger = createLogger({
            sinks: [sink],
            context: () => {
                logger.warn("logged from the provider");
                return { traceId: "t-1" };
            },
        });

        logger.info("page loaded");

        expect(messages(sink.records)).toEqual(["page loaded"]);
    });
});

describe("redaction", () => {
    it("replaces a listed key in call-site, bound and context properties, whatever its case", () => {
        const { logger, records } = captureLogger({
            redact: ["password", "Authorization"],
            context: () => ({ authorization: "Bearer abc" }),
        });

        logger.with({ PASSWORD: "hunter2" }).info("signed in", { Password: "hunter3", user: "ada" });

        expect(records[0]?.properties).toEqual({
            authorization: "[redacted]",
            PASSWORD: "[redacted]",
            Password: "[redacted]",
            user: "ada",
        });
    });

    it("renders the message from the redacted value", () => {
        const { logger, records } = captureLogger({ redact: ["password"] });

        logger.info("Signing in {User} with {Password}", { User: "ada", Password: "hunter2" });

        expect(messages(records)).toEqual(["Signing in ada with [redacted]"]);
    });

    it("finds the key at any depth, in arrays, maps and an error's own fields and cause", () => {
        const { logger, records } = captureLogger({ redact: ["token"] });
        const failure = Object.assign(new TypeError("request failed", { cause: { token: "c" } }), {
            config: { headers: { token: "e" } },
            status: 401,
        });

        logger.error("Request failed", failure, {
            request: { items: [{ token: "a", id: 1 }], lookup: new Map([["token", "m"]]) },
        });

        const { error, request } = records[0]?.properties ?? {};
        expect(request).toEqual({
            items: [{ token: "[redacted]", id: 1 }],
            lookup: new Map([["token", "[redacted]"]]),
        });
        expect(error).toBeInstanceOf(TypeError);
        expect(error).toMatchObject({
            name: "TypeError",
            message: "request failed",
            stack: failure.stack,
            cause: { token: "[redacted]" },
            config: { headers: { token: "[redacted]" } },
            status: 401,
        });
    });

    it("leaves the caller's objects as they were and keeps values with nothing to hide", () => {
        const { logger, records } = captureLogger({ redact: ["password"] });
        const user = { name: "ada", password: "hunter2" };
        const failure = new Error("save failed");
        const order = { id: 7 };

        logger.error("Could not save", failure, { user, order });

        expect(user.password).toBe("hunter2");
        expect(records[0]?.properties.error).toBe(failure);
        expect(records[0]?.properties.order).toBe(order);
    });

    it("gives every sink the same redacted record", () => {
        const first = getMemorySink();
        const second = getMemorySink();
        const logger = createLogger({ redact: ["password"], sinks: [first, second] });

        logger.info("signed in", { password: "hunter2" });

        expect(first.records[0]?.properties).toEqual({ password: "[redacted]" });
        expect(second.records[0]).toBe(first.records[0]);
    });

    it("handles cycles and unreadable values without throwing or leaking", () => {
        const { logger, records } = captureLogger({ redact: ["password"] });
        const cyclic: Record<string, unknown> = { password: "hunter2" };
        cyclic.self = cyclic;
        const hostile = {
            get value(): never {
                throw new Error("no value for you");
            },
        };
        const unreadable = new Proxy<Record<string, unknown>>(
            {},
            {
                ownKeys: () => {
                    throw new Error("no keys for you");
                },
            },
        );

        expect(() => logger.info("cyclic", { cyclic, hostile })).not.toThrow();
        expect(() => logger.info("unreadable", unreadable)).not.toThrow();

        expect(records.map((record) => record.properties)).toEqual([
            { cyclic: { password: "[redacted]", self: "[Circular]" }, hostile: { value: "[Unserializable]" } },
            {},
        ]);
    });

    it("calls a redact function for every key and logs what it returns", () => {
        const { logger, records } = captureLogger({
            redact: (key, value) => {
                if (key === "email" && typeof value === "string") return value.replace(/^[^@]+/, "***");
                if (key === "secret") throw new Error("cannot decide");
                return value;
            },
        });

        logger.info("Invited {email}", { email: "ada@example.com", nested: { email: "bob@example.com", secret: 1 } });

        expect(records[0]).toMatchObject({
            message: "Invited ***@example.com",
            properties: { email: "***@example.com", nested: { email: "***@example.com", secret: "[redacted]" } },
        });
    });
});

describe("level per category", () => {
    it("uses the most specific matching prefix, and the logger's minimum level elsewhere", () => {
        const { logger, records } = captureLogger({
            category: "app",
            minLevel: "warn",
            levels: { "app.orders": "debug", "app.orders.sync": "error", "app.order": "error" },
        });

        logger.info("root, below warn");
        logger.child("orders").debug("orders, at debug");
        logger.child(["orders", "list"]).debug("below orders, at debug");
        logger.child(["orders", "sync"]).warn("sync, below error");
        logger.child("orders.sync").error("sync as one segment, at error");

        expect(messages(records)).toEqual([
            "orders, at debug",
            "below orders, at debug",
            "sync as one segment, at error",
        ]);
    });

    it("still applies a sink's own minimum level", () => {
        const verbose = getMemorySink();
        const important = getMemorySink();
        const logger = createLogger({
            levels: { noisy: "error" },
            sinks: [verbose, { sink: important, minLevel: "warn" }],
        });

        logger.child("noisy").warn("quiet category");
        logger.child("orders").info("ordinary category");
        logger.child("noisy").error("loud enough");

        expect(messages(verbose.records)).toEqual(["ordinary category", "loud enough"]);
        expect(messages(important.records)).toEqual(["loud enough"]);
    });
});

function failing(): never {
    throw new Error("sink is broken");
}

describe("sink failures", () => {
    it("writes the first failure of each sink to the console and stays quiet after that", () => {
        const consoleError = vi.spyOn(console, "error").mockReturnValue();
        const healthy = getMemorySink();
        const logger = createLogger({ category: "app", sinks: [failing, failing, healthy] });

        logger.child("orders").info("first");
        logger.info("second");

        expect(consoleError).toHaveBeenCalledTimes(2);
        expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('"app.orders"'), new Error("sink is broken"));
        expect(messages(healthy.records)).toEqual(["first", "second"]);
    });

    it("reports the rejection of a sink that is an async function, instead of leaving it unhandled", async () => {
        const failure = new Error("store is down");
        const onSinkError = vi.fn<(error: unknown, record: LogRecord) => void>();
        const logger = createLogger({
            onSinkError,
            sinks: [
                async () => {
                    throw failure;
                },
            ],
        });

        logger.warn("Saved");
        expect(onSinkError).not.toHaveBeenCalled();
        await Promise.resolve();
        await Promise.resolve();

        expect(onSinkError.mock.calls).toEqual([[failure, expect.objectContaining({ message: "Saved" })]]);
    });

    it("does not send what onSinkError logs back to an async sink that rejected", async () => {
        const rejecting = vi.fn<(record: LogRecord) => Promise<void>>(async () => {
            throw new Error("store is down");
        });
        const memory = getMemorySink();
        const logger = createLogger({
            onSinkError: () => logger.warn("Sink failed"),
            sinks: [rejecting, memory],
        });

        logger.info("Saved");
        for (let turn = 0; turn < 10; turn++) await Promise.resolve();

        expect(rejecting).toHaveBeenCalledTimes(1);
        expect(memory.records.map((record) => record.message)).toEqual(["Saved", "Sink failed"]);
    });

    it("calls onSinkError for every failure instead of the console, with the error and the record", () => {
        const consoleError = vi.spyOn(console, "error").mockReturnValue();
        const onSinkError = vi.fn<(error: unknown, record: LogRecord) => void>();
        const healthy = getMemorySink();
        const logger = createLogger({ onSinkError, sinks: [failing, healthy] });

        logger.info("first");
        logger.info("second");

        expect(consoleError).not.toHaveBeenCalled();
        expect(onSinkError.mock.calls).toEqual([
            [new Error("sink is broken"), healthy.records[0]],
            [new Error("sink is broken"), healthy.records[1]],
        ]);
    });

    it("survives a reporter that throws, logs, or finds no working console", () => {
        const healthy = getMemorySink();
        const logger = createLogger({
            sinks: [failing, healthy],
            onSinkError: () => {
                logger.error("reported through the logger");
                throw new Error("reporter is broken too");
            },
        });
        vi.spyOn(console, "error").mockImplementation(() => {
            throw new Error("console is broken");
        });
        const plain = createLogger({ sinks: [failing] });

        expect(() => logger.info("page loaded")).not.toThrow();
        expect(() => plain.info("page loaded")).not.toThrow();
        expect(messages(healthy.records)).toEqual(["reported through the logger", "page loaded"]);
    });
});

class OrderService {
    readonly orders: number[] = [];
}

function syncOrders(): void {}

describe("category from a class or function", () => {
    it("uses the name of a class or function", () => {
        const { logger, records } = captureLogger({ category: "app" });
        logger.child(OrderService).info("from a class");
        logger.child(syncOrders).info("from a function");

        expect(records.map((record) => record.category)).toEqual([
            ["app", "OrderService"],
            ["app", "syncOrders"],
        ]);
    });

    it("falls back to a placeholder when the class or function has no name", () => {
        const { logger } = captureLogger();

        const unnamed = [
            class {
                readonly orders: number[] = [];
            },
        ];

        expect(unnamed.map((source) => logger.child(source).category)).toEqual([["anonymous"]]);
        expect(logger.child(() => {}).category).toEqual(["anonymous"]);
    });
});
