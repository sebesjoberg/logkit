import { format } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logLevels } from "../../src/core/types.js";
import { getConsoleSink } from "../../src/sinks/console.js";
import { logRecord } from "../helpers.js";

function setTerminal(stream: "stdout" | "stderr", isTerminal: boolean): void {
    Object.defineProperty(process[stream], "isTTY", { value: isTerminal, configurable: true });
}

const plainLine = /^\d\d:\d\d:20\.000 WARN {2}\[app\.orders\] Order 42 is late$/;
const coloredLine = "\u001B[33mWARN \u001B[0m \u001B[2m[app.orders]\u001B[0m Order 42 is late";

describe("console sink in a terminal", () => {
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

    it("writes the local time, the level, the category and the message, then the properties as an object", () => {
        const warn = vi.spyOn(console, "warn").mockReturnValue();
        const info = vi.spyOn(console, "info").mockReturnValue();
        const sink = getConsoleSink();

        sink(logRecord());
        sink(logRecord({ level: "info", category: [], template: "Started", properties: {} }));

        expect(warn).toHaveBeenCalledWith("%s", expect.stringMatching(plainLine), { orderId: 42 });
        expect(info).toHaveBeenCalledWith(expect.stringMatching(/^\d\d:\d\d:20\.000 INFO {2}Started$/));
    });

    it('writes the UTC time with a Z when timestamps are "utc", and the local time without one when they are on', () => {
        const warn = vi.spyOn(console, "warn").mockReturnValue();
        const record = logRecord({ timestamp: Date.UTC(2026, 0, 2, 3, 4, 5, 6), properties: {}, template: "Late" });
        const local = new Date(2026, 0, 2, 3, 4, 5, 6).getTime();

        getConsoleSink({ timestamps: "utc" })(record);
        getConsoleSink({ timestamps: true })({ ...record, timestamp: local });

        expect(warn).toHaveBeenNthCalledWith(1, "03:04:05.006Z WARN  [app.orders] Late");
        expect(warn).toHaveBeenNthCalledWith(2, "03:04:05.006 WARN  [app.orders] Late");
    });

    it("leaves the time out when timestamps are off", () => {
        const warn = vi.spyOn(console, "warn").mockReturnValue();

        getConsoleSink({ timestamps: false })(logRecord({ properties: {}, template: "Order is late" }));

        expect(warn).toHaveBeenCalledWith("WARN  [app.orders] Order is late");
    });

    it("colours the level and dims the category when the level's stream is a terminal", () => {
        const warn = vi.spyOn(console, "warn").mockReturnValue();
        const info = vi.spyOn(console, "info").mockReturnValue();
        setTerminal("stderr", true);
        const sink = getConsoleSink({ timestamps: false });

        sink(logRecord());
        sink(logRecord({ level: "info" }));

        expect(warn).toHaveBeenCalledWith("%s", coloredLine, { orderId: 42 });
        expect(info).toHaveBeenCalledWith("%s", "INFO  [app.orders] Order 42 is late", { orderId: 42 });
    });

    it("dims the time", () => {
        const debug = vi.spyOn(console, "debug").mockReturnValue();

        getConsoleSink({ colors: true })(
            logRecord({ level: "debug", category: [], template: "Started", properties: {} }),
        );

        const line = String(debug.mock.calls[0]?.[0]).replaceAll("\u001B", "^");
        expect(line).toMatch(/^\^\[2m\d\d:\d\d:20\.000\^\[0m \^\[90mDEBUG\^\[0m Started$/);
    });

    it.each([
        { name: "NO_COLOR turns colours off on a terminal", env: { NO_COLOR: "1" }, terminal: true, colored: false },
        { name: "FORCE_COLOR turns colours on without a terminal", env: { FORCE_COLOR: "1" }, colored: true },
        { name: "FORCE_COLOR=0 turns colours off on a terminal", env: { FORCE_COLOR: "0" }, terminal: true },
        { name: "colors: false wins over a terminal", options: { colors: false }, terminal: true, colored: false },
        { name: "colors: true wins over NO_COLOR", options: { colors: true }, env: { NO_COLOR: "1" }, colored: true },
    ])("$name", ({ env = {}, options = {}, terminal = false, colored = false }) => {
        const warn = vi.spyOn(console, "warn").mockReturnValue();
        for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
        setTerminal("stderr", terminal);

        getConsoleSink({ timestamps: false, ...options })(logRecord());

        const line = colored ? coloredLine : "WARN  [app.orders] Order 42 is late";
        expect(warn).toHaveBeenCalledWith("%s", line, { orderId: 42 });
    });

    it("passes a caught error as its own argument, so its stack is printed", () => {
        const error = vi.spyOn(console, "error").mockReturnValue();
        const caught = new Error("disk full");
        const sink = getConsoleSink({ timestamps: false });

        sink(logRecord({ level: "error", message: "Could not save", properties: { orderId: 42, error: caught } }));
        sink(logRecord({ level: "error", message: "Could not save", properties: { error: caught } }));

        expect(error).toHaveBeenNthCalledWith(1, "%s", "ERROR [app.orders] Could not save", { orderId: 42 }, caught);
        expect(error).toHaveBeenNthCalledWith(2, "%s", "ERROR [app.orders] Could not save", caught);
    });

    it("writes the formatter's line with console.log at every level, so that every line goes to stdout", () => {
        const log = vi.spyOn(console, "log").mockReturnValue();
        const methods = logLevels.map((level) => vi.spyOn(console, level).mockReturnValue());
        const sink = getConsoleSink({ formatter: (record) => `${record.level} ${record.message}` });

        for (const level of logLevels) sink(logRecord({ level }));

        expect(log.mock.calls).toEqual(logLevels.map((level) => ["%s", `${level} Order 42 is late`]));
        for (const method of methods) expect(method).not.toHaveBeenCalled();
    });

    it("leaves timestamps and colors to the formatter", () => {
        const log = vi.spyOn(console, "log").mockReturnValue();
        setTerminal("stdout", true);

        getConsoleSink({ timestamps: "utc", colors: true, formatter: (record) => record.message })(logRecord());

        expect(log).toHaveBeenCalledWith("%s", "Order 42 is late");
    });

    it("writes a % in the formatter's line as it is", () => {
        const log = vi.spyOn(console, "log").mockReturnValue();
        const lines: string[] = [];
        log.mockImplementation((...args: unknown[]) => void lines.push(format(...args)));

        getConsoleSink({ formatter: () => "100%s done %c %d%%" })(logRecord());

        expect(lines).toEqual(["100%s done %c %d%%"]);
    });
});
