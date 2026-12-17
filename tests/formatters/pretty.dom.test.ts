import { describe, expect, it, vi } from "vitest";
import { pretty } from "../../src/formatters/pretty.js";
import { logRecord } from "../helpers.js";

describe("pretty in a browser", () => {
    it("leaves out the time and the colours by default: a string cannot carry the styles of developer tools", () => {
        vi.stubEnv("FORCE_COLOR", "1");

        const line = pretty()(logRecord({ properties: {}, template: "Order 42 is late" }));
        vi.unstubAllEnvs();

        expect(line).toBe("WARN  [app.orders] Order 42 is late");
    });

    it("writes the time and ANSI colours when asked to", () => {
        const record = logRecord({ timestamp: Date.UTC(2026, 0, 2, 3, 4, 5, 6), properties: {}, template: "Late" });

        expect(pretty({ timestamps: "utc", colors: true })(record)).toBe(
            "\u001B[2m03:04:05.006Z\u001B[0m \u001B[33mWARN \u001B[0m \u001B[2m[app.orders]\u001B[0m Late",
        );
    });
});
