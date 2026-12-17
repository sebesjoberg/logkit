import { toWireRecord } from "../../src/index.js";
import { describe, expect, it } from "vitest";
import { batchToOtlpLogs, batchToOtlpTraces, parseLogBatch, parseSpanBatch } from "../../src/server.js";
import type { ParseLimits, SpanParseLimits, WireBatch, WireSpanBatch } from "../../src/server.js";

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
    it("keeps the marker of a string that the sink cut at the default limit", () => {
        const record = toWireRecord({
            timestamp: 1_700_000_000_000,
            level: "info",
            category: ["app"],
            template: "Loaded {Body}",
            message: "Loaded",
            properties: { Body: "x".repeat(9000) },
        });

        const [parsed] = parsedBatch({ records: [record] }).records;

        const body = parsed?.properties?.["Body"];
        expect(typeof body === "string" && body.length).toBe(8000);
        expect(body).toMatch(/\.\.\.\[truncated\]$/);
    });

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

    it("removes control characters from property keys and category segments, and drops those with nothing left", () => {
        const record = validRecord({
            category: ["app\u0000", "\n", "", "orders"],
            properties: {
                "order\u0000Id\n": 42,
                "": 1,
                "\u007f": 2,
                "__pro\u0000to__": 3,
                note: "a\nb",
                nested: { "": 1, "k\t": 2 },
            },
        });

        const batch = parsedBatch({ context: { "": 1, "page\r": "/" }, records: [record] });

        expect(batch.records[0]?.category).toEqual(["app", "orders"]);
        expect(batch.records[0]?.properties).toEqual({ orderId: 42, note: "a\nb", nested: { k: 2 } });
        expect(Object.getPrototypeOf(batch.records[0]?.properties)).toBe(Object.prototype);
        expect(batch.context).toEqual({ page: "/" });
    });

    it("removes DEL and C1 control characters from property keys and category segments", () => {
        const record = validRecord({
            category: ["app\u009b", "\u0085"],
            properties: { "order\u007fId\u0080": 42, "\u009f": 1 },
        });

        const [parsed] = parsedBatch({ records: [record] }).records;

        expect(parsed?.category).toEqual(["app"]);
        expect(parsed?.properties).toEqual({ orderId: 42 });
    });

    it("removes control characters from the message and the template but keeps tab and line feed", () => {
        const text = "Save\u0000 failed\r\n\tat save (app.js:1)\u0007\u007f\u0085";
        const record = validRecord({ message: text, template: text });

        const [parsed] = parsedBatch({ records: [record] }).records;

        expect(parsed?.message).toBe("Save failed\n\tat save (app.js:1)");
        expect(parsed?.template).toBe("Save failed\n\tat save (app.js:1)");
    });

    it("removes terminal escape sequences down to their printable rest, so no colour or cursor code survives", () => {
        const record = validRecord({
            message: "\u001b[31mred\u001b[0m \u009b2J\u001b]0;title\u0007",
        });

        expect(parsedBatch({ records: [record] }).records[0]?.message).toBe("[31mred[0m 2J]0;title");
    });

    it("removes control characters from string values at every depth and from the context", () => {
        const properties = {
            note: "a\r\nb\u001b",
            nested: { list: ["x\u0000\ty", { deep: "\u009bz\n" }] },
        };

        const batch = parsedBatch({ context: { page: "/\u001b[2J" }, records: [validRecord({ properties })] });

        expect(batch.records[0]?.properties).toEqual({ note: "a\nb", nested: { list: ["x\ty", { deep: "z\n" }] } });
        expect(batch.context).toEqual({ page: "/[2J" });
    });

    it("removes control characters before cutting, so the cut keeps the full length of printable text", () => {
        const record = validRecord({ message: "\u001b\u001b\u001babcdef", template: "abc\r\ndef" });

        const [parsed] = parsedBatch({ records: [record] }, { maxStringLength: 4 }).records;

        expect(parsed?.message).toBe("abcd");
        expect(parsed?.template).toBe("abc\n");
    });

    it("drops a property key that is cut to a prototype key", () => {
        const batch = parsedBatch(
            {
                records: [
                    validRecord({ message: "m", template: "t", properties: { __proto__x: { polluted: true }, ok: 1 } }),
                ],
            },
            { maxStringLength: 9 },
        );

        expect(batch.records[0]?.properties).toEqual({ ok: 1 });
        expect(Object.getPrototypeOf(batch.records[0]?.properties)).toBe(Object.prototype);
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

function validSpan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const startTime = Date.now() - 500;
    return {
        traceId: "0af7651916cd43dd8448eb211c80319c",
        spanId: "b7ad6b7169203331",
        name: "GET",
        kind: "client",
        startTime,
        endTime: startTime + 120.5,
        status: "unset",
        attributes: { "http.request.method": "GET", "http.response.status_code": 200 },
        ...overrides,
    };
}

function parsedSpans(body: unknown, limits?: SpanParseLimits): WireSpanBatch {
    const result = parseSpanBatch(body, limits);
    if (!result.ok) throw new Error(`expected a valid batch, got ${result.error.code}: ${result.error.message}`);
    return result.batch;
}

const hour = 3_600_000;
const now = Date.now();

describe("parseSpanBatch", () => {
    it("accepts a batch as JSON text or as parsed JSON", () => {
        const span = validSpan({ parentSpanId: "00f067aa0ba902b7", status: "error" });
        const body = { context: { release: "1.2.3" }, dropped: 2, spans: [span] };
        const expected = { ok: true, batch: { context: { release: "1.2.3" }, dropped: 2, spans: [span] }, rejected: 0 };

        expect(parseSpanBatch(body)).toEqual(expected);
        expect(parseSpanBatch(JSON.stringify(body))).toEqual(expected);
    });

    it("discards fields that are not part of the wire format", () => {
        const span = validSpan();

        const batch = parsedSpans({
            spans: [{ ...span, admin: true, resource: { "service.name": "forged" } }],
            tenant: "forged",
        });

        expect(batch).toEqual({ context: {}, dropped: 0, spans: [span] });
    });

    it.each([
        ["text that is not JSON", "{not json", "invalid_json"],
        ["a body that is not an object", [1, 2], "invalid_batch"],
        ["a null body", null, "invalid_batch"],
        ["a log batch", { records: [] }, "invalid_batch"],
        ["spans that is not an array", { spans: { 0: validSpan() } }, "invalid_batch"],
    ])("rejects %s", (_name, body, code) => {
        expect(parseSpanBatch(body)).toMatchObject({ ok: false, error: { code } });
    });

    it("rejects a batch with more spans than allowed", () => {
        expect(parseSpanBatch({ spans: [validSpan(), validSpan(), validSpan()] }, { maxRecords: 2 })).toMatchObject({
            ok: false,
            error: { code: "too_many_records" },
        });
    });

    it.each([
        ["a span that is not an object", "oops"],
        ["a null span", null],
        ["a span that is an array", [validSpan()]],
        ["a missing trace id", validSpan({ traceId: undefined })],
        ["a trace id that is too short", validSpan({ traceId: "0af7651916cd43dd" })],
        ["a trace id that is too long", validSpan({ traceId: "0af7651916cd43dd8448eb211c80319c00" })],
        ["a trace id in upper case", validSpan({ traceId: "0AF7651916CD43DD8448EB211C80319C" })],
        ["a trace id that is not hex", validSpan({ traceId: "zaf7651916cd43dd8448eb211c80319c" })],
        ["an all-zero trace id", validSpan({ traceId: "0".repeat(32) })],
        ["a trace id with a line break after it", validSpan({ traceId: "0af7651916cd43dd8448eb211c80319c\n" })],
        ["a trace id that is a number", validSpan({ traceId: 12 })],
        ["a missing span id", validSpan({ spanId: undefined })],
        ["a span id of the wrong length", validSpan({ spanId: "b7ad6b71" })],
        ["a span id that is not hex", validSpan({ spanId: "b7ad6b716920333g" })],
        ["an all-zero span id", validSpan({ spanId: "0".repeat(16) })],
        ["a parent span id that is not valid", validSpan({ parentSpanId: "nope" })],
        ["a null parent span id", validSpan({ parentSpanId: null })],
        ["an all-zero parent span id", validSpan({ parentSpanId: "0".repeat(16) })],
        ["a span that is its own parent", validSpan({ parentSpanId: "b7ad6b7169203331" })],
        ["a missing name", validSpan({ name: undefined })],
        ["an empty name", validSpan({ name: "" })],
        ["a name that is not a string", validSpan({ name: { text: "GET" } })],
        ["a kind logkit does not send", validSpan({ kind: "server" })],
        ["a kind given as its OTLP number", validSpan({ kind: 3 })],
        ["an unknown status", validSpan({ status: "failed" })],
        ["a missing status", validSpan({ status: undefined })],
        ["a start time that is not a number", validSpan({ startTime: "yesterday" })],
        ["a start time as a numeric string", validSpan({ startTime: String(Date.now()) })],
        ["a missing end time", validSpan({ endTime: undefined })],
        ["a null end time", validSpan({ endTime: null })],
        ["an end time before the start time", validSpan({ startTime: now, endTime: now - 1 })],
        ["a span longer than allowed", validSpan({ startTime: Date.now() - 2 * hour, endTime: Date.now() })],
        ["a start time long ago", validSpan({ startTime: 1000, endTime: 1100 })],
        ["a negative start time", validSpan({ startTime: -5, endTime: -1 })],
        ["a name of only white space and control characters", validSpan({ name: " \n\u0000\u007f" })],
        ["times far in the future", validSpan({ startTime: Date.now() + 48 * hour, endTime: Date.now() + 48 * hour })],
        ["an end time beyond what a date can hold", validSpan({ startTime: Date.now(), endTime: 1e300 })],
        ["attributes that are an array", validSpan({ attributes: ["http.request.method"] })],
        ["attributes that are a string", validSpan({ attributes: "all" })],
        ["null attributes", validSpan({ attributes: null })],
    ])("leaves out %s, counts it and keeps the valid spans", (_name, span) => {
        const first = validSpan({ name: "first" });
        const last = validSpan({ name: "last" });

        expect(parseSpanBatch({ spans: [first, span, last] })).toEqual({
            ok: true,
            batch: { context: {}, dropped: 0, spans: [first, last] },
            rejected: 1,
        });
    });

    it("rejects times that JSON text can carry but a number cannot", () => {
        const body = JSON.stringify({ spans: [validSpan()] }).replace(/"endTime":[\d.]+/, '"endTime":1e999');

        expect(parseSpanBatch(body)).toMatchObject({ ok: true, batch: { spans: [] }, rejected: 1 });
    });

    it("applies its own bounds for duration and distance from the server's clock", () => {
        const long = validSpan({ startTime: now - 2 * hour, endTime: now });
        const old = validSpan({ startTime: now - 3 * hour, endTime: now - 3 * hour + 5 });

        expect(parseSpanBatch({ spans: [long] }, { maxDurationMs: 3 * hour })).toMatchObject({ rejected: 0 });
        expect(parseSpanBatch({ spans: [old] })).toMatchObject({ rejected: 0 });
        expect(parseSpanBatch({ spans: [old] }, { maxAgeMs: hour })).toMatchObject({ rejected: 1 });
    });

    it("rejects the whole batch for one invalid span when asked to, and says which span", () => {
        const body = { spans: [validSpan(), validSpan({ kind: "server" })] };

        expect(parseSpanBatch(body, { invalidRecords: "reject" })).toMatchObject({
            ok: false,
            error: { code: "invalid_record", index: 1 },
        });
        expect(parseSpanBatch({ spans: [validSpan()] }, { invalidRecords: "reject" })).toMatchObject({
            ok: true,
            rejected: 0,
        });
    });

    it("keeps a span without attributes, and only attribute values that are strings, finite numbers or booleans", () => {
        const bare = validSpan();
        delete bare.attributes;
        const attributes = { text: "a", count: 2, ratio: 0.5, flag: false, none: null, list: [1], nested: { a: 1 } };

        const batch = parsedSpans({ spans: [bare, validSpan({ attributes })] });

        expect(batch.spans[0]?.attributes).toEqual({});
        expect(batch.spans[1]?.attributes).toEqual({ text: "a", count: 2, ratio: 0.5, flag: false });
    });

    it("cuts the name, attribute keys, attribute strings, attribute count and the context to the limits", () => {
        const span = validSpan({
            name: "0123456789",
            attributes: { abcdefghij: "0123456789", skipped: null, second: 2, third: 3, fourth: 4 },
        });

        const batch = parsedSpans(
            { context: { page: "abcdefghij", deep: { level2: { level3: 1 } } }, spans: [span] },
            { maxStringLength: 4, maxAttributes: 3, maxDepth: 2 },
        );

        expect(batch.spans[0]).toMatchObject({ name: "0123", attributes: { abcd: "0123", seco: 2, thir: 3 } });
        expect(Object.keys(batch.spans[0]?.attributes ?? {})).toHaveLength(3);
        expect(batch.context).toEqual({ page: "abcd", deep: { leve: "[Truncated]" } });
    });

    it("drops attribute keys that would reach the object prototype, and a dropped count that is not a count", () => {
        const span = JSON.stringify(validSpan({ attributes: {} })).replace(
            '"attributes":{}',
            '"attributes":{"__proto__":"polluted","constructor":"x","prototype":1,"ok":1}',
        );

        const batch = parsedSpans(`{"spans":[${span}],"dropped":-5,"context":{"__proto__":{"polluted":true}}}`);

        expect(batch.spans[0]?.attributes).toEqual({ ok: 1 });
        expect(Object.getPrototypeOf(batch.spans[0]?.attributes)).toBe(Object.prototype);
        expect(batch.dropped).toBe(0);
        expect(batch.context).toEqual({});
        expect({}).not.toHaveProperty("polluted");
        expect(parsedSpans({ spans: [], dropped: "many" }).dropped).toBe(0);
        expect(parsedSpans({ spans: [], dropped: 1.5 }).dropped).toBe(0);
    });

    it("rejects a negative time whatever the allowed distance from the server's clock", () => {
        const span = validSpan({ startTime: -5, endTime: -1 });

        expect(parseSpanBatch({ spans: [span] }, { maxAgeMs: Infinity })).toMatchObject({ rejected: 1 });
    });

    it("removes control characters from the name and attribute keys, and drops a key with nothing left", () => {
        const attributes = {
            "ten\u0000ant\n": "a\nb",
            "": "empty",
            "\u0001\u007f": "control only",
            "__pro\u0000to__": "x",
        };

        const batch = parsedSpans({ spans: [validSpan({ name: "GET\u0000 /api\r\n", attributes })] });

        expect(batch.spans[0]?.name).toBe("GET /api");
        expect(batch.spans[0]?.attributes).toEqual({ tenant: "a\nb" });
        expect(Object.getPrototypeOf(batch.spans[0]?.attributes)).toBe(Object.prototype);
    });

    it("removes every control character from the name, tab and C1 included", () => {
        const name = "GET\t/api\u001b[2J\u009b\u0085\u007f";

        expect(parsedSpans({ spans: [validSpan({ name })] }).spans[0]?.name).toBe("GET/api[2J");
    });

    it("removes control characters from string attribute values but keeps tab and line feed", () => {
        const attributes = { "error.stack": "Error\r\n\tat load\u001b[0m\u009b", "\u009bkey\u007f": "v", count: 2 };

        const batch = parsedSpans({ spans: [validSpan({ attributes })] });

        expect(batch.spans[0]?.attributes).toEqual({ "error.stack": "Error\n\tat load[0m", key: "v", count: 2 });
    });

    it("rejects a name that is only C1 control characters", () => {
        expect(parseSpanBatch({ spans: [validSpan({ name: "\u0085\u009b" })] })).toMatchObject({ rejected: 1 });
    });

    it("drops an attribute key that is cut to a prototype key", () => {
        const span = validSpan({ attributes: { __proto__x: "polluted", ok: 1 } });

        const batch = parsedSpans({ spans: [span] }, { maxStringLength: 9 });

        expect(batch.spans[0]?.attributes).toEqual({ ok: 1 });
        expect(Object.getPrototypeOf(batch.spans[0]?.attributes)).toBe(Object.prototype);
    });
});

describe("batchToOtlpTraces", () => {
    it("takes the resource from the server alone and lets server attributes win over the browser's", () => {
        const batch = parsedSpans(
            {
                context: { release: "1.2.3", tenant: "forged-by-context", nested: { a: 1 } },
                spans: [
                    validSpan({
                        startTime: 1_700_000_000_000,
                        endTime: 1_700_000_000_120,
                        attributes: { "http.request.method": "GET", tenant: "forged", "service.name": "forged" },
                    }),
                ],
            },
            { maxAgeMs: Number.MAX_SAFE_INTEGER },
        );

        const request = batchToOtlpTraces(batch, {
            resource: { "service.name": "shop-web" },
            attributes: { tenant: "acme" },
        });

        expect(request.resourceSpans[0]?.resource.attributes).toEqual([
            { key: "service.name", value: { stringValue: "shop-web" } },
        ]);
        expect(request.resourceSpans[0]?.scopeSpans[0]?.spans).toEqual([
            {
                traceId: "0af7651916cd43dd8448eb211c80319c",
                spanId: "b7ad6b7169203331",
                name: "GET",
                kind: 3,
                startTimeUnixNano: "1700000000000000000",
                endTimeUnixNano: "1700000000120000000",
                attributes: [
                    { key: "http.request.method", value: { stringValue: "GET" } },
                    { key: "client.release", value: { stringValue: "1.2.3" } },
                    { key: "client.tenant", value: { stringValue: "forged-by-context" } },
                    { key: "tenant", value: { stringValue: "acme" } },
                ],
            },
        ]);
    });

    it("keeps the server's attributes when the client prefix is turned off", () => {
        const batch = parsedSpans({ context: { tenant: "forged" }, spans: [validSpan({ attributes: {} })] });

        const request = batchToOtlpTraces(batch, { resource: {}, attributes: { tenant: "acme" }, clientPrefix: "" });

        expect(request.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes).toEqual([
            { key: "tenant", value: { stringValue: "acme" } },
        ]);
    });

    it("leaves out a span attribute or context field named as something the server stamps on the resource", () => {
        const batch = parsedSpans({
            context: { "user.id": "forged" },
            spans: [validSpan({ attributes: { "service.name": "forged", "deployment.environment.name": "x", ok: 1 } })],
        });

        const request = batchToOtlpTraces(batch, {
            resource: { "service.name": "shop-web", "deployment.environment.name": "production", "user.id": "u-17" },
            clientPrefix: "",
        });

        expect(request.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes).toEqual([
            { key: "ok", value: { intValue: "1" } },
        ]);
    });
});
