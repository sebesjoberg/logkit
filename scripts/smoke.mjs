// Runtime smoke test of the built package, without a test runner, so it runs on every supported runtime.
// Usage: node scripts/smoke.mjs [package root]   (default: the repository root, which needs a built dist)
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url)));
const manifest = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));

const timeout = setTimeout(() => {
    console.error("Smoke test timed out");
    process.exit(1);
}, 20_000);

const entries = {};
for (const [subpath, target] of Object.entries(manifest.exports)) {
    if (typeof target === "string") continue;
    entries[subpath] = await import(pathToFileURL(resolve(root, target.import)).href);
    assert.ok(Object.keys(entries[subpath]).length > 0, `${subpath} exports nothing`);
}

const { createLogger, createTelemetry, getConsoleSink, getHttpSink, getHttpSpanSink, getMemorySink } = entries["."];

const bodies = [];
const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
        bodies.push(body);
        response.writeHead(204).end();
    });
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}/api/logs`;

const memory = getMemorySink();
const logger = createLogger({
    category: "smoke",
    sinks: [getConsoleSink(), getHttpSink({ url }), memory],
});
logger.child("orders").warn("Order {OrderId} is late", { OrderId: 7 });
await logger.flush();
logger.dispose();

const telemetry = createTelemetry({ spans: getHttpSpanSink({ url }), propagateTo: () => true });
await telemetry.fetch(`${url}?token=secret`, { method: "POST", body: "{}" });
await telemetry.dispose();

const faro = entries["./faro"].getFaroSinks({ url, app: { name: "smoke" } });
const faroTelemetry = createTelemetry({
    category: "smoke",
    sinks: [faro.logs],
    spans: faro.spans,
    propagateTo: () => true,
});
faroTelemetry.logger.info("Faro {Kind}", { Kind: "log" });
await faroTelemetry.fetch(url);
await faroTelemetry.dispose();
await new Promise((done) => server.close(done));

assert.equal(memory.records.length, 1, "the memory sink kept one record");
assert.equal(bodies.length, 5, "the HTTP sink, two traced fetches, the span sink and the Faro sinks sent requests");
const payload = JSON.parse(bodies[4]);
assert.equal(payload.meta.app.name, "smoke", "the Faro payload names the app");
assert.equal(payload.logs[0].message, "Faro log", "the Faro payload carries the log");
assert.equal(payload.traces.resourceSpans[0].scopeSpans[0].spans.length, 1, "the Faro payload carries the span");
const batch = entries["./server"].parseSpanBatch(bodies[2]);
assert.ok(batch.ok && batch.batch.spans.length === 1 && batch.rejected === 0, "the span batch is valid");
assert.equal(batch.batch.spans[0].attributes["url.full"], url, "the span has the URL without its query string");
assert.match(bodies[0], /Order \{OrderId\} is late/, "the request body carries the template");
assert.match(bodies[0], /"OrderId":7/, "the request body carries the property");

const { jsonLines, pretty } = entries["."];
const cyclic = { OrderId: 7, total: 10n, error: new Error("disk full") };
cyclic.self = cyclic;
const record = {
    timestamp: Date.UTC(2026, 0, 2, 3, 4, 5, 6),
    level: "warn",
    category: ["smoke"],
    template: "Order {OrderId} is late",
    message: "Order 7 is late",
    properties: cyclic,
};
const line = JSON.parse(jsonLines()(record));
assert.equal(line.timestamp, "2026-01-02T03:04:05.006Z", "jsonLines writes the time as ISO 8601 in UTC");
assert.equal(line.self.self, "[Circular]", "jsonLines writes a cycle as a marker");
assert.equal(line.total, "10", "jsonLines writes a BigInt as a string");
assert.match(
    pretty({ timestamps: "utc", colors: false })(record),
    /^03:04:05\.006Z WARN {2}\[smoke\] Order 7 is late /,
);

clearTimeout(timeout);
const runtime = globalThis.Deno
    ? `Deno ${globalThis.Deno.version.deno}`
    : globalThis.Bun
      ? `Bun ${globalThis.Bun.version}`
      : `Node ${process.versions.node}`;
console.log(`Smoke test passed on ${runtime}: ${Object.keys(entries).join(", ")}`);
