import { createLogger, getHttpSink } from "../../dist/index.js";

const logger = createLogger({
    sinks: [getHttpSink({ url: "http://127.0.0.1:9/api/logs", maxAttempts: 2, retryBaseDelayMs: 200 })],
});
logger.info("Refused twice");
await logger.dispose();
console.log("disposed after the last attempt");
