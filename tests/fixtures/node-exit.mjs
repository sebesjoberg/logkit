import { createLogger, getHttpSink } from "../../dist/index.js";

const logger = createLogger({
    sinks: [getHttpSink({ url: "http://127.0.0.1:9/api/logs", flushIntervalMs: 600_000 })],
});
logger.info("Queued and never flushed");
console.log("end of script");
