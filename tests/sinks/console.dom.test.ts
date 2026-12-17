import { describe, expect, it, vi } from "vitest";
import { getConsoleSink } from "../../src/sinks/console.js";
import { logRecord } from "../helpers.js";

describe("console sink in a browser", () => {
    it("styles the level and category by level and leaves the time to developer tools", () => {
        const warn = vi.spyOn(console, "warn").mockReturnValue();
        const error = vi.spyOn(console, "error").mockReturnValue();
        const sink = getConsoleSink();

        sink(logRecord());
        sink(logRecord({ level: "error", category: [], template: "Save failed", properties: {} }));

        expect(warn).toHaveBeenCalledWith("%c%s%c %s", "color: #b8860b", "WARN  [app.orders]", "", "Order 42 is late", {
            orderId: 42,
        });
        expect(error).toHaveBeenCalledWith("%c%s%c %s", "color: #d1242f", "ERROR", "", "Save failed");
    });

    it("writes one plain line when colours are off, whatever the environment says", () => {
        const warn = vi.spyOn(console, "warn").mockReturnValue();
        vi.stubEnv("FORCE_COLOR", "1");

        getConsoleSink({ colors: false })(logRecord());
        vi.unstubAllEnvs();

        expect(warn).toHaveBeenCalledWith("%s", "WARN  [app.orders] Order 42 is late", { orderId: 42 });
    });

    it("puts the time in the styled prefix when timestamps are on", () => {
        const warn = vi.spyOn(console, "warn").mockReturnValue();

        getConsoleSink({ timestamps: true })(logRecord({ properties: {}, template: "Order is late" }));

        expect(warn).toHaveBeenCalledWith(
            "%c%s%c %s",
            "color: #b8860b",
            expect.stringMatching(/^\d\d:\d\d:20\.000 WARN {2}\[app\.orders\]$/),
            "",
            "Order is late",
        );
    });

    it('puts the UTC time with a Z in the styled prefix when timestamps are "utc"', () => {
        const warn = vi.spyOn(console, "warn").mockReturnValue();
        const timestamp = Date.UTC(2026, 0, 2, 23, 59, 58, 7);

        getConsoleSink({ timestamps: "utc" })(logRecord({ timestamp, properties: {}, template: "Order is late" }));

        expect(warn).toHaveBeenCalledWith(
            "%c%s%c %s",
            "color: #b8860b",
            "23:59:58.007Z WARN  [app.orders]",
            "",
            "Order is late",
        );
    });

    it("writes what a custom format returns and nothing else", () => {
        const info = vi.spyOn(console, "info").mockReturnValue();
        const sink = getConsoleSink({ format: (record) => [`${record.category.join("/")}: ${record.message}`] });

        sink(logRecord({ level: "info" }));

        expect(info).toHaveBeenCalledWith("app/orders: Order 42 is late");
    });
});
