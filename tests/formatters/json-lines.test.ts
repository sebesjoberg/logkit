import { describe, expect, it } from "vitest";
import { toWireRecord } from "../../src/core/serialize.js";
import type { JsonObject } from "../../src/core/types.js";
import { jsonLines } from "../../src/formatters/json-lines.js";
import { toOtlpLogs } from "../../src/otlp/mapping.js";
import { logRecord } from "../helpers.js";

const traceId = "0af7651916cd43dd8448eb211c80319c";
const spanId = "b7ad6b7169203331";

function parsed(line: string): JsonObject {
    expect(line).not.toMatch(/[\n\r]/);
    const value: unknown = JSON.parse(line);
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not an object");
    return Object.fromEntries(Object.entries(value));
}

describe("jsonLines", () => {
    it("writes the fixed fields first, then the properties at the top level", () => {
        const line = jsonLines()(
            logRecord({
                timestamp: Date.UTC(2026, 11, 16, 10, 15, 2, 123),
                properties: { orderId: 42, traceId, spanId },
            }),
        );

        expect(line).toBe(
            '{"timestamp":"2026-12-16T10:15:02.123Z","severity_text":"WARN","severity_number":13,' +
                '"body":"Order 42 is late","log.record.template":"Order {orderId} is late","scope.name":"app.orders",' +
                `"trace_id":"${traceId}","span_id":"${spanId}","orderId":42}`,
        );
    });

    it("keeps the names of the fixed fields, which queries and the Stability page rely on", () => {
        const line = parsed(jsonLines()(logRecord({ properties: { traceId, spanId } })));

        expect(Object.keys(line)).toEqual([
            "timestamp",
            "severity_text",
            "severity_number",
            "body",
            "log.record.template",
            "scope.name",
            "trace_id",
            "span_id",
        ]);
    });

    it("writes the same values under the same names as the OTLP mapping", () => {
        const record = logRecord({
            level: "error",
            timestamp: 1_700_000_000_123,
            properties: { orderId: 42, traceId, spanId },
        });
        const line = parsed(jsonLines()(record));
        const [resourceLogs] = toOtlpLogs([toWireRecord(record)], {}).resourceLogs;
        const [scopeLogs] = resourceLogs?.scopeLogs ?? [];
        const [otlp] = scopeLogs?.logRecords ?? [];
        const attributes = Object.fromEntries((otlp?.attributes ?? []).map(({ key, value }) => [key, value]));

        expect(String(line.timestamp)).toBe(
            new Date(Number(BigInt(otlp?.timeUnixNano ?? "") / 1_000_000n)).toISOString(),
        );
        expect(line.severity_text).toBe(otlp?.severityText);
        expect(line.severity_number).toBe(otlp?.severityNumber);
        expect(line.body).toBe(otlp?.body.stringValue);
        expect(attributes["log.record.template"]).toEqual({ stringValue: line["log.record.template"] });
        expect(line["scope.name"]).toBe(scopeLogs?.scope.name);
        expect(line.trace_id).toBe(otlp?.traceId);
        expect(line.span_id).toBe(otlp?.spanId);
        expect(Object.keys(attributes)).toEqual(["orderId", "log.record.template"]);
        expect(line.orderId).toBe(42);
    });

    it("writes the four levels with OTLP's severity text and number", () => {
        const severities = (["debug", "info", "warn", "error"] as const).map((level) => {
            const line = parsed(jsonLines()(logRecord({ level })));
            return [line.severity_text, line.severity_number];
        });

        expect(severities).toEqual([
            ["DEBUG", 5],
            ["INFO", 9],
            ["WARN", 13],
            ["ERROR", 17],
        ]);
    });

    it("leaves out trace_id and span_id when the record has no trace, and writes an empty scope name for no category", () => {
        const line = parsed(jsonLines()(logRecord({ category: [], properties: {} })));

        expect(line).not.toHaveProperty("trace_id");
        expect(line).not.toHaveProperty("span_id");
        expect(line["scope.name"]).toBe("");
    });

    it("writes one line that JSON.parse reads back, whatever the message and the properties hold", () => {
        const cyclic: Record<string, unknown> = { name: "loop" };
        cyclic.self = cyclic;
        const caught = new Error("disk\nfull");
        const control = "tab\tbell\u0007nul\u0000 line\r\nseparator\u2028end";

        const line = jsonLines()(
            logRecord({
                level: "error",
                template: "Could not save\n{path}",
                message: "Could not save\nC:\\orders\\42.json",
                properties: { path: "C:\\orders\\42.json", control, cyclic, total: 10n, error: caught },
            }),
        );
        const fields = parsed(line);

        expect(fields.body).toBe("Could not save\nC:\\orders\\42.json");
        expect(fields.control).toBe(control);
        expect(fields.cyclic).toEqual({ name: "loop", self: "[Circular]" });
        expect(fields.total).toBe("10");
        expect(fields.error).toEqual({ name: "Error", message: "disk\nfull", stack: caught.stack });
    });

    it("does not let a property replace a fixed field, even one the record does not have", () => {
        const fields = parsed(
            jsonLines()(
                logRecord({
                    properties: { body: "forged", severity_text: "DEBUG", trace_id: "f".repeat(32), timestamp: 0 },
                }),
            ),
        );

        expect(fields.body).toBe("Order {orderId} is late");
        expect(fields.severity_text).toBe("WARN");
        expect(fields).not.toHaveProperty("trace_id");
        expect(fields.timestamp).toBe("2023-11-14T22:13:20.000Z");
    });

    it("writes the attributes on every line, over a property of the same name but never over a fixed field", () => {
        const format = jsonLines({ attributes: { "service.name": "shop-api", body: "forged", ratio: Number.NaN } });

        const fields = parsed(format(logRecord({ properties: { orderId: 42, "service.name": "other" } })));

        expect(fields["service.name"]).toBe("shop-api");
        expect(fields.body).toBe("Order 42 is late");
        expect(fields.ratio).toBe("NaN");
        expect(fields.orderId).toBe(42);
    });

    it("applies the limits to the property values", () => {
        const format = jsonLines({ limits: { maxStringLength: 20, maxEntries: 2 } });

        const fields = parsed(format(logRecord({ properties: { note: "x".repeat(100), items: [1, 2, 3] } })));

        expect(fields.note).toBe("xxxxxx...[truncated]");
        expect(fields.items).toEqual([1, 2, "[Truncated]"]);
    });

    it("writes a time it cannot represent as Invalid Date instead of throwing", () => {
        const fields = parsed(jsonLines()(logRecord({ timestamp: Number.NaN })));

        expect(fields.timestamp).toBe("Invalid Date");
    });
});
