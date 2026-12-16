import { createLogger, getHttpSink } from "../../dist/index.js";

const logger = createLogger({
    sinks: [getHttpSink({ url: "http://127.0.0.1:9/api/logs", maxBatchSize: 1, retryBaseDelayMs: 600_000 })],
});
logger.info("Sent at once, refused, and left waiting for its retry");
console.log("end of script");
