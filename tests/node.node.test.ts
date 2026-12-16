import { describe, expect, it } from "vitest";
import { createLogContext, traceProperties } from "../src/node.js";
import { captureLogger } from "./helpers.js";

const traceId = "0af7651916cd43dd8448eb211c80319c";
const spanId = "b7ad6b7169203331";

describe("log context", () => {
    it("gives every record logged inside run its properties, across awaits and for concurrent runs", async () => {
        const requestContext = createLogContext();
        const { logger, records } = captureLogger({ context: requestContext.get });

        async function handle(request: string): Promise<void> {
            await new Promise((resolve) => setTimeout(resolve, request === "a" ? 5 : 1));
            logger.info("handled {request}", { request });
        }
        await Promise.all([
            requestContext.run({ traceId: "trace-a" }, () => handle("a")),
            requestContext.run({ traceId: "trace-b" }, () => handle("b")),
        ]);
        logger.info("outside");

        expect(records.map((record) => record.properties)).toEqual([
            { traceId: "trace-b", request: "b" },
            { traceId: "trace-a", request: "a" },
            {},
        ]);
    });

    it("merges a nested run onto the outer one and returns what the function returns", () => {
        const context = createLogContext();

        const inner = context.run({ traceId: "t-1", user: "outer" }, () =>
            context.run({ user: "inner", orderId: 7 }, () => context.get()),
        );

        expect(inner).toEqual({ traceId: "t-1", user: "inner", orderId: 7 });
        expect(context.get()).toBeUndefined();
    });
});

describe("trace properties from a traceparent header", () => {
    it("reads the trace id and span id, also from a repeated header", () => {
        expect(traceProperties(`00-${traceId}-${spanId}-01`)).toEqual({ traceId, spanId });
        expect(traceProperties([`00-${traceId}-${spanId}-00`, "ignored"])).toEqual({ traceId, spanId });
    });

    it.each([
        ["a missing header", undefined],
        ["a null header", null],
        ["an invalid header", "not-a-traceparent"],
        ["no values", []],
    ])("gives no properties for %s", (_name, header) => {
        expect(traceProperties(header)).toEqual({});
    });
});
