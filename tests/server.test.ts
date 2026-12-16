import { describe, expect, it } from "vitest";
import { batchToOtlpLogs, parseLogBatch } from "../src/server.js";
import type { ParseLimits, WireBatch } from "../src/server.js";

function validRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        timestamp: 1_700_000_000_000,
        level: "error",
        category: ["app"],
        template: "Save failed for {orderId}",
        message: "Save failed for 42",
        properties: { orderId: 42 },
        ...overrides,
    };
}

function parsedBatch(body: unknown, limits?: ParseLimits): WireBatch {
    const result = parseLogBatch(body, limits);
    if (!result.ok) throw new Error(`expected a valid batch, got ${result.error.code}: ${result.error.message}`);
    return result.batch;
}

describe("parseLogBatch", () => {
    it("accepts a batch as JSON text or as parsed JSON", () => {
        const body = { context: { release: "1.2.3" }, dropped: 2, records: [validRecord()] };
        const expected = {
            ok: true,
            batch: { context: { release: "1.2.3" }, dropped: 2, records: [validRecord()] },
            rejected: 0,
        };

        expect(parseLogBatch(body)).toEqual(expected);
        expect(parseLogBatch(JSON.stringify(body))).toEqual(expected);
    });

    it("discards fields that are not part of the wire format", () => {
        const batch = parsedBatch({
            records: [validRecord({ admin: true, traceId: "nope", spanId: 5 })],
            tenant: "forged",
        });

        expect(batch).toEqual({ context: {}, dropped: 0, records: [validRecord()] });
    });

    it("keeps a well-formed trace id and span id", () => {
        const ids = { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331" };

        expect(parsedBatch({ records: [validRecord(ids)] }).records[0]).toMatchObject(ids);
    });

    it.each([
        ["text that is not JSON", "{not json", "invalid_json"],
        ["a body that is not an object", [1, 2], "invalid_batch"],
        ["a null body", null, "invalid_batch"],
        ["records that is not an array", { records: "all of them" }, "invalid_batch"],
    ])("rejects %s", (_name, body, code) => {
        expect(parseLogBatch(body)).toMatchObject({ ok: false, error: { code } });
    });

    it("rejects a batch with more records than allowed", () => {
        const records = [validRecord(), validRecord(), validRecord()];

        expect(parseLogBatch({ records }, { maxRecords: 2 })).toMatchObject({
            ok: false,
            error: { code: "too_many_records" },
        });
    });

    it.each([
        ["a record that is not an object", "oops"],
        ["a timestamp that is not a number", validRecord({ timestamp: "yesterday" })],
        ["an unknown level", validRecord({ level: "critical" })],
        ["a category that is not an array", validRecord({ category: "app" })],
        ["a category with a non-string segment", validRecord({ category: ["app", 1] })],
        ["a message that is not a string", validRecord({ message: { text: "hi" } })],
        ["a template that is not a string", validRecord({ template: 12 })],
    ])("leaves out %s, counts it and keeps the valid records", (_name, record) => {
        const first = validRecord({ message: "first" });
        const last = validRecord({ message: "last" });

        expect(parseLogBatch({ records: [first, record, last] })).toEqual({
            ok: true,
            batch: { context: {}, dropped: 0, records: [first, last] },
            rejected: 1,
        });
    });

    it("leaves out a record whose level the endpoint does not accept", () => {
        const body = { records: [validRecord({ level: "debug" }), validRecord({ level: "warn" })] };

        const result = parseLogBatch(body, { allowedLevels: ["warn", "error"] });

        expect(result).toMatchObject({ ok: true, batch: { records: [{ level: "warn" }] }, rejected: 1 });
    });

    it("rejects the whole batch for one invalid record when asked to, and says which record", () => {
        const body = { records: [validRecord(), validRecord({ level: "critical" })] };

        expect(parseLogBatch(body, { invalidRecords: "reject" })).toMatchObject({
            ok: false,
            error: { code: "invalid_record", index: 1 },
        });
        expect(parseLogBatch({ records: [validRecord()] }, { invalidRecords: "reject" })).toMatchObject({
            ok: true,
            rejected: 0,
        });
    });

    it("still rejects a malformed envelope when invalid records are dropped", () => {
        expect(parseLogBatch({ records: "all of them" }, { invalidRecords: "drop" })).toMatchObject({
            ok: false,
            error: { code: "invalid_batch" },
        });
    });

    it("cuts strings, nesting, entry counts and category depth to the limits", () => {
        const properties = { text: "0123456789", nested: { level2: { level3: 1 } }, list: [1, 2, 3, 4], extra: 1 };
        const record = validRecord({
            category: ["a", "b", "c"],
            message: "0123456789",
            template: "0123456789",
            properties,
        });

        const batch = parsedBatch(
            { context: { page: "abcdefghij" }, records: [record] },
            { maxStringLength: 4, maxDepth: 2, maxEntries: 3, maxCategoryDepth: 2 },
        );

        expect(batch).toEqual({
            context: { page: "abcd" },
            dropped: 0,
            records: [
                validRecord({
                    category: ["a", "b"],
                    message: "0123",
                    template: "0123",
                    properties: { text: "0123", nest: { leve: "[Truncated]" }, list: [1, 2, 3] },
                }),
            ],
        });
    });

    it("drops keys that would reach the object prototype, and a negative dropped count", () => {
        const record = JSON.stringify(validRecord({ properties: {} })).replace(
            '"properties":{}',
            '"properties":{"__proto__":{"polluted":true},"constructor":1,"ok":1}',
        );

        const batch = parsedBatch(`{"records":[${record}],"dropped":-5}`);

        expect(batch.records[0]?.properties).toEqual({ ok: 1 });
        expect(batch.dropped).toBe(0);
        expect({}).not.toHaveProperty("polluted");
    });

    it("uses the message as template when a client sends none", () => {
        const record = validRecord();
        delete record.template;

        expect(parsedBatch({ records: [record] }).records[0]?.template).toBe("Save failed for 42");
    });
});

describe("batchToOtlpLogs", () => {
    it("prefixes everything the browser supplied so it cannot replace a server-stamped attribute", () => {
        const batch = parsedBatch({
            context: { release: "1.2.3", tenant: "forged-by-context" },
            records: [validRecord({ properties: { tenant: "forged", "user.id": "admin", orderId: 42 } })],
        });

        const request = batchToOtlpLogs(batch, {
            resource: { "service.name": "shop-web" },
            attributes: { tenant: "acme", "user.id": "u-17" },
        });

        expect(request.resourceLogs[0]?.resource.attributes).toEqual([
            { key: "service.name", value: { stringValue: "shop-web" } },
        ]);
        expect(request.resourceLogs[0]?.scopeLogs[0]?.logRecords[0]?.attributes).toEqual([
            { key: "client.release", value: { stringValue: "1.2.3" } },
            { key: "client.tenant", value: { stringValue: "forged" } },
            { key: "client.user.id", value: { stringValue: "admin" } },
            { key: "client.orderId", value: { intValue: "42" } },
            { key: "log.record.template", value: { stringValue: "Save failed for {orderId}" } },
            { key: "tenant", value: { stringValue: "acme" } },
            { key: "user.id", value: { stringValue: "u-17" } },
        ]);
    });

    it("keeps the server's own attributes even when the client prefix is turned off", () => {
        const batch = parsedBatch({
            records: [validRecord({ properties: { "log.record.template": "forged", tenant: "forged" } })],
        });

        const request = batchToOtlpLogs(batch, { resource: {}, attributes: { tenant: "acme" }, clientPrefix: "" });

        expect(request.resourceLogs[0]?.scopeLogs[0]?.logRecords[0]?.attributes).toEqual([
            { key: "log.record.template", value: { stringValue: "Save failed for {orderId}" } },
            { key: "tenant", value: { stringValue: "acme" } },
        ]);
    });
});
