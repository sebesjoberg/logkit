import { createLogger, getMemorySink } from "../../dist/index.js";
import { createLogContext, traceProperties } from "../../dist/node.js";

const requestContext = createLogContext();
const memory = getMemorySink();
const logger = createLogger({ context: requestContext.get, sinks: [memory] });

const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
await requestContext.run(traceProperties(traceparent), async () => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    logger.info("Handled {Path}", { Path: "/orders" });
});
await logger.dispose();

console.log(JSON.stringify(memory.records.map((record) => record.properties)));
