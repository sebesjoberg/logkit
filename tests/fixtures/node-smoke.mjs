import { createServer } from "node:http";
import { createLogger, createTracedFetch, getConsoleSink, getHttpSink, getMemorySink } from "../../dist/index.js";
import { parseLogBatch } from "../../dist/server.js";

const received = [];
const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
        const result = parseLogBatch(body);
        if (result.ok) received.push(...result.batch.records);
        response.writeHead(result.ok ? 204 : 400).end();
    });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}/api/logs`;

const memory = getMemorySink();
const logger = createLogger({
    category: "smoke",
    sinks: [{ sink: getConsoleSink(), minLevel: "error" }, getHttpSink({ url }), memory],
});
createTracedFetch({ logger });
logger.child("orders").warn("Order {OrderId} is late", { OrderId: 7 });
await logger.flush();
await logger.dispose();
server.close();

console.log(JSON.stringify({ received, kept: memory.records.length }));
