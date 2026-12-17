import { formatWithOptions } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LogRecord } from "../../src/core/types.js";
import { pretty } from "../../src/formatters/pretty.js";
import { getConsoleSink } from "../../src/sinks/console.js";
import { logRecord } from "../helpers.js";

function setTerminal(stream: "stdout" | "stderr", isTerminal: boolean): void {
    Object.defineProperty(process[stream], "isTTY", { value: isTerminal, configurable: true });
}

// What Node prints for the arguments the console sink passes without a formatter: console.log formats its
// arguments with util.formatWithOptions, with colours when it writes to a terminal.
function printedByDefaultLayout(record: LogRecord, options: { colors: boolean; timestamps?: boolean | "utc" }): string {
    const method = vi.spyOn(console, record.level).mockReturnValue();
    getConsoleSink(options)(record);
    const args = method.mock.calls[0] ?? [];
    method.mockRestore();
    return formatWithOptions({ colors: options.colors }, ...args);
}

const caught = new Error("disk full");
const records: [string, LogRecord][] = [
    ["a record without properties", logRecord({ level: "info", category: [], template: "Started", properties: {} })],
    ["a record with properties", logRecord({ properties: { orderId: 42, items: [{ sku: "A-1" }] } })],
    ["a record with an error", logRecord({ level: "error", properties: { error: caught } })],
    [
        "a record with properties and an error",
        logRecord({ level: "error", properties: { orderId: 42, error: caught } }),
    ],
];

describe("pretty", () => {
    const isTerminal = { stdout: process.stdout.isTTY, stderr: process.stderr.isTTY };

    beforeEach(() => {
        vi.stubEnv("NO_COLOR", undefined);
        vi.stubEnv("FORCE_COLOR", undefined);
        setTerminal("stdout", false);
        setTerminal("stderr", false);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        setTerminal("stdout", isTerminal.stdout);
        setTerminal("stderr", isTerminal.stderr);
    });

    it.each(records)("writes %s as the default layout prints it", (_name, record) => {
        expect(pretty()(record)).toBe(printedByDefaultLayout(record, { colors: false }));
        expect(pretty({ colors: true })(record)).toBe(printedByDefaultLayout(record, { colors: true }));
        expect(pretty({ timestamps: "utc" })(record)).toBe(
            printedByDefaultLayout(record, { colors: false, timestamps: "utc" }),
        );
    });

    it("writes the local time, the level, the category, the message and the properties on one line", () => {
        const line = pretty()(logRecord());

        expect(line).toMatch(/^\d\d:\d\d:20\.000 WARN {2}\[app\.orders\] Order 42 is late \{ orderId: 42 \}$/);
    });

    it("writes the UTC time with a Z, or no time", () => {
        const record = logRecord({ timestamp: Date.UTC(2026, 0, 2, 3, 4, 5, 6), properties: {}, template: "Late" });

        expect(pretty({ timestamps: "utc" })(record)).toBe("03:04:05.006Z WARN  [app.orders] Late");
        expect(pretty({ timestamps: false })(record)).toBe("WARN  [app.orders] Late");
    });

    it("colours when stdout is a terminal, where the console sink writes a formatter's lines, at every level", () => {
        const format = pretty({ timestamps: false });
        const record = logRecord({ properties: {}, template: "Order 42 is late" });
        expect(format(record)).toBe("WARN  [app.orders] Order 42 is late");

        setTerminal("stderr", true);
        expect(format(record)).toBe("WARN  [app.orders] Order 42 is late");

        setTerminal("stdout", true);
        expect(format(record)).toBe("\u001B[33mWARN \u001B[0m \u001B[2m[app.orders]\u001B[0m Order 42 is late");
    });

    it("follows NO_COLOR and FORCE_COLOR", () => {
        const record = logRecord({ properties: {}, template: "Order 42 is late" });
        setTerminal("stdout", true);
        vi.stubEnv("NO_COLOR", "1");
        expect(pretty({ timestamps: false })(record)).toBe("WARN  [app.orders] Order 42 is late");

        vi.stubEnv("NO_COLOR", undefined);
        setTerminal("stdout", false);
        vi.stubEnv("FORCE_COLOR", "1");
        expect(pretty({ timestamps: false })(record)).toContain("\u001B[33m");
    });

    it("writes the properties as JSON and an error as its stack where Node's util is not there", () => {
        vi.spyOn(process, "getBuiltinModule").mockImplementation(() => {
            throw new Error("not here");
        });
        const cyclic: Record<string, unknown> = { orderId: 42 };
        cyclic.self = cyclic;

        const line = pretty({ timestamps: false })(
            logRecord({ level: "error", properties: { order: cyclic, total: 10n, error: caught } }),
        );

        expect(line).toBe(
            `ERROR [app.orders] Order {orderId} is late ` +
                `{"order":{"orderId":42,"self":"[Circular]"},"total":"10"} ${String(caught.stack)}`,
        );
    });

    it("returns one string that a sink can write anywhere", () => {
        const log = vi.spyOn(console, "log").mockReturnValue();

        getConsoleSink({ formatter: pretty({ timestamps: false }) })(logRecord({ level: "error" }));

        expect(log).toHaveBeenCalledWith("%s", "ERROR [app.orders] Order 42 is late { orderId: 42 }");
    });
});
