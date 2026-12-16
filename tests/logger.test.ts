import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { createLogger, getConsoleSink, getHttpSink, getMemorySink } from "../src/index.js";
import type { LogRecord, LoggerOptions, RootLogger } from "../src/index.js";
import { captureLogger, fetchReturning, sentBodies } from "./helpers.js";
import type { FetchMock } from "./helpers.js";

const loggers: RootLogger[] = [];

function create(options: LoggerOptions): RootLogger {
    const logger = createLogger(options);
    loggers.push(logger);
    return logger;
}

function messages(records: readonly LogRecord[]): string[] {
    return records.map((record) => record.message);
}

function raiseError(): void {
    window.dispatchEvent(new ErrorEvent("error", { message: "boom", error: new Error("boom") }));
}

afterEach(() => {
    for (const logger of loggers.splice(0)) logger.dispose();
    localStorage.clear();
});

describe("logger", () => {
    it("passes a sink the record with its level, category, template, rendered message and properties", () => {
        vi.useFakeTimers({ now: 1_700_000_000_000 });
        const received: LogRecord[] = [];
        const logger = create({ category: "app", sinks: [(record) => received.push(record)] });

        logger.child("orders").warn("Could not save order {OrderId}", { OrderId: 7 });
        vi.useRealTimers();

        expect(received).toEqual([
            {
                timestamp: 1_700_000_000_000,
                level: "warn",
                category: ["app", "orders"],
                template: "Could not save order {OrderId}",
                message: "Could not save order 7",
                properties: { OrderId: 7 },
            },
        ]);
    });

    it("logs at each level, with log as another name for info", () => {
        const { logger, records } = captureLogger();

        logger.debug("a");
        logger.info("b");
        logger.log("c");
        logger.warn("d");
        logger.error("e");

        expect(records.map((record) => record.level)).toEqual(["debug", "info", "info", "warn", "error"]);
    });

    it("extends the category for each child and accepts several segments at once", () => {
        const { logger, records } = captureLogger({ category: ["shop"] });

        logger.child("orders").child(["list", "row"]).info("rendered");
        logger.info("started");

        expect(records.map((record) => record.category)).toEqual([["shop", "orders", "list", "row"], ["shop"]]);
    });

    it("keeps separately created loggers apart", () => {
        const first = captureLogger();
        const second = captureLogger();

        first.logger.info("only in the first");

        expect(messages(first.records)).toEqual(["only in the first"]);
        expect(second.records).toHaveLength(0);
    });
});

describe("message rendering", () => {
    it("leaves a placeholder without a property as written", () => {
        const { logger, records } = captureLogger();

        logger.info("Loaded {Count} of {Total} rows", { Count: 3 });

        expect(messages(records)).toEqual(["Loaded 3 of {Total} rows"]);
    });

    it("renders objects, errors, cycles, symbols and bigints without throwing", () => {
        const { logger, records } = captureLogger();
        const cyclic: Record<string, unknown> = { id: 7 };
        cyclic.self = cyclic;
        const hostile = {
            get value(): never {
                throw new Error("no value for you");
            },
        };

        logger.info("{Object} {Error} {Cyclic} {Symbol} {BigInt} {Null} {Missing} {Hostile}", {
            Object: { id: "c-7", tags: ["a"] },
            Error: new RangeError("index out of range"),
            Cyclic: cyclic,
            Symbol: Symbol("marker"),
            BigInt: 10n,
            Null: null,
            Missing: undefined,
            Hostile: hostile,
        });

        expect(messages(records)).toEqual([
            '{"id":"c-7","tags":["a"]} RangeError: index out of range {"id":7,"self":"[Circular]"} ' +
                'Symbol(marker) 10 null null {"value":"[Unserializable]"}',
        ]);
    });

    it("does not throw when the properties themselves cannot be read", () => {
        const { logger, records } = captureLogger();
        const hostile = new Proxy<Record<string, unknown>>(
            {},
            {
                getOwnPropertyDescriptor: () => {
                    throw new Error("no properties for you");
                },
            },
        );

        expect(() => logger.info("Loaded {Count} rows", hostile)).not.toThrow();
        expect(messages(records)).toEqual(["Loaded {Count} rows"]);
    });
});

describe("logging a caught value", () => {
    it("stores the value given after the template as the error property, next to other properties", () => {
        const { logger, records } = captureLogger();
        const failure = new TypeError("save failed");

        logger.error("Could not save order {OrderId}: {error}", failure, { OrderId: 7 });
        logger.error("Could not load orders", failure);

        expect(records).toMatchObject([
            { message: "Could not save order 7: TypeError: save failed", properties: { OrderId: 7, error: failure } },
            { message: "Could not load orders", properties: { error: failure } },
        ]);
    });

    it("treats a thrown value that is not an Error as the error too", () => {
        const { logger, records } = captureLogger();

        logger.error("Request failed", "timeout");

        expect(records[0]?.properties).toEqual({ error: "timeout" });
    });

    it("treats a plain object after the template as properties", () => {
        const { logger, records } = captureLogger();

        logger.error("Could not save order {OrderId}", { OrderId: 7 });

        expect(records[0]).toMatchObject({ message: "Could not save order 7", properties: { OrderId: 7 } });
    });
});

describe("sink filtering", () => {
    it("gives each sink only the records at or above its minimum level", () => {
        const verbose = getMemorySink();
        const important = getMemorySink();
        const logger = create({ sinks: [verbose, { sink: important, minLevel: "warn" }] });

        logger.debug("cache miss");
        logger.info("page loaded");
        logger.warn("slow response");
        logger.error("save failed");

        expect(messages(verbose.records)).toEqual(["cache miss", "page loaded", "slow response", "save failed"]);
        expect(messages(important.records)).toEqual(["slow response", "save failed"]);
    });

    it("uses the logger's minimum level for a sink that sets none", () => {
        const plain = getMemorySink();
        const verbose = getMemorySink();
        const logger = create({ minLevel: "error", sinks: [plain, { sink: verbose, minLevel: "debug" }] });

        logger.warn("slow response");

        expect(plain.records).toHaveLength(0);
        expect(verbose.records).toHaveLength(1);
    });

    it("gives a sink only the categories it asked for, matched by prefix", () => {
        const orders = getMemorySink();
        const logger = create({ category: "app", sinks: [{ sink: orders, categories: [["app", "orders"], "audit"] }] });

        logger.child("orders").info("in orders");
        logger.child(["orders", "list"]).info("below orders");
        logger.child("ordersArchive").info("only looks similar");
        logger.info("at the root");

        expect(messages(orders.records)).toEqual(["in orders", "below orders"]);
    });
});

describe("sink isolation", () => {
    it("keeps a throwing sink from breaking the caller or the other sinks", () => {
        const healthy = getMemorySink();
        const logger = create({
            sinks: [
                () => {
                    throw new Error("sink is broken");
                },
                healthy,
            ],
        });

        expect(() => logger.info("page loaded")).not.toThrow();
        expect(messages(healthy.records)).toEqual(["page loaded"]);
    });

    it("does not hand a sink the records it logs while handling one", () => {
        const other = getMemorySink();
        const seen: string[] = [];
        const logger: RootLogger = create({
            sinks: [
                (record) => {
                    seen.push(record.message);
                    logger.warn("logged from inside the sink");
                },
                other,
            ],
        });

        logger.info("page loaded");

        expect(seen).toEqual(["page loaded"]);
        expect(messages(other.records)).toEqual(["logged from inside the sink", "page loaded"]);
    });
});

describe("sink lifecycle", () => {
    it("flushes and disposes the sinks that have those methods and skips the ones that do not", async () => {
        const flush = vi.fn<() => Promise<void>>(async () => {});
        const dispose = vi.fn<() => void>();
        const withLifecycle = Object.assign((): void => {}, { flush, dispose });
        const logger = create({ sinks: [withLifecycle, { sink: Object.assign((): void => {}, { flush }) }, () => {}] });

        await logger.flush();
        logger.dispose();

        expect(flush).toHaveBeenCalledTimes(2);
        expect(dispose).toHaveBeenCalledTimes(1);
    });

    it("resolves flush even when a sink's flush rejects", async () => {
        const failing = Object.assign((): void => {}, {
            flush: async (): Promise<void> => {
                throw new Error("backend is down");
            },
        });
        const logger = create({ sinks: [failing] });

        await expect(logger.flush()).resolves.toBeUndefined();
    });

    it("stops logging once disposed", () => {
        const { logger, records } = captureLogger();

        logger.dispose();
        logger.info("after dispose");

        expect(records).toHaveLength(0);
    });
});

describe("console and backend together", () => {
    let fetch: FetchMock;
    let consoleDebug: MockInstance<typeof console.debug>;
    let consoleInfo: MockInstance<typeof console.info>;

    function createWith(options: Partial<LoggerOptions> = {}): RootLogger {
        return create({
            sinks: [
                { sink: getConsoleSink(), minLevel: "debug" },
                { sink: getHttpSink({ url: "/api/logs", fetch }), minLevel: "warn" },
            ],
            ...options,
        });
    }

    function sentMessages(): unknown[] {
        return sentBodies(fetch).flatMap((body) => {
            if (typeof body !== "object" || body === null || !("records" in body) || !Array.isArray(body.records)) {
                return [];
            }
            return body.records.map((record: { message?: unknown }) => record.message);
        });
    }

    beforeEach(() => {
        fetch = fetchReturning(204);
        consoleDebug = vi.spyOn(console, "debug").mockReturnValue();
        consoleInfo = vi.spyOn(console, "info").mockReturnValue();
        vi.spyOn(console, "warn").mockReturnValue();
        vi.spyOn(console, "error").mockReturnValue();
    });

    it("writes debug to the console but sends only warnings and above to the backend", async () => {
        const logger = createWith();

        logger.debug("cache miss");
        logger.info("page loaded");
        logger.warn("slow response");
        logger.error("save failed");
        await logger.flush();

        expect(consoleDebug).toHaveBeenCalledTimes(1);
        expect(consoleInfo).toHaveBeenCalledTimes(1);
        expect(sentMessages()).toEqual(["slow response", "save failed"]);
    });

    it("sends verbose records when the level override is stored in localStorage", async () => {
        localStorage.setItem("web-logkit:level", "debug");
        const logger = createWith();

        logger.debug("cache miss");
        await logger.flush();

        expect(sentMessages()).toEqual(["cache miss"]);
    });

    it("reads the override from a custom key and ignores a value that is not a level", async () => {
        localStorage.setItem("support:level", "loud");
        const logger = createWith({ levelOverrideKey: "support:level" });

        logger.debug("cache miss");
        await logger.flush();

        expect(logger.getLevelOverride()).toBeUndefined();
        expect(sentMessages()).toEqual([]);
    });

    it("ignores a stored override when the key is turned off", () => {
        localStorage.setItem("web-logkit:level", "debug");

        expect(createWith({ levelOverrideKey: false }).getLevelOverride()).toBeUndefined();
    });

    it("switches the override at runtime and remembers it for the next page load", async () => {
        const logger = createWith();

        logger.setLevelOverride("debug");
        logger.debug("verbose on");
        logger.setLevelOverride(undefined);
        logger.debug("verbose off");
        await logger.flush();

        expect(sentMessages()).toEqual(["verbose on"]);
        expect(localStorage.getItem("web-logkit:level")).toBeNull();
        logger.setLevelOverride("error");
        expect(localStorage.getItem("web-logkit:level")).toBe("error");
    });

    it("sends uncaught errors to the backend unless capturing is turned off", async () => {
        const logger = createWith();
        raiseError();
        await logger.flush();
        expect(sentMessages()).toEqual(["Uncaught error: boom"]);

        logger.dispose();
        fetch.mockClear();
        const withoutCapture = createWith({ captureGlobalErrors: false });
        raiseError();
        await withoutCapture.flush();
        expect(sentMessages()).toEqual([]);
    });

    it("logs captured errors under the logger's category and the configured subcategory", () => {
        const defaults = getMemorySink();
        const custom = getMemorySink();
        create({ category: "app", sinks: [defaults] });
        create({ category: "app", sinks: [custom], captureGlobalErrors: { category: "crash" } });

        raiseError();

        expect(defaults.records[0]?.category).toEqual(["app", "unhandled"]);
        expect(custom.records[0]?.category).toEqual(["app", "crash"]);
    });

    it("stops capturing errors once disposed", () => {
        const sink = getMemorySink();
        const logger = create({ sinks: [sink] });

        logger.dispose();
        raiseError();

        expect(sink.records).toHaveLength(0);
    });

    it("does not send the backend its own delivery failures", async () => {
        fetch.mockRejectedValue(new TypeError("Failed to fetch"));
        const logger = create({ sinks: [getHttpSink({ url: "/api/logs", fetch, maxAttempts: 1 })] });

        logger.error("save failed");
        await logger.flush();
        await logger.flush();

        expect(fetch).toHaveBeenCalledTimes(1);
    });
});
