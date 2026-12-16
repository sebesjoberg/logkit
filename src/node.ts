import { AsyncLocalStorage } from "node:async_hooks";
import { parseTraceparent } from "./trace.js";

export interface LogContext {
    /** Runs `fn` with these properties on every record logged inside it, on top of those of an outer `run`. */
    run<T>(properties: Record<string, unknown>, fn: () => T): T;
    /** The properties of the `run` the caller is inside, or `undefined` outside one. Pass it as `context`. */
    get(): Record<string, unknown> | undefined;
}

/**
 * Creates a store for properties that follow an asynchronous call chain, such as the trace id of the request
 * being handled. Pass its `get` as the `context` option of `createLogger`.
 */
export function createLogContext(): LogContext {
    const storage = new AsyncLocalStorage<Record<string, unknown>>();
    return {
        run: (properties, fn) => storage.run({ ...storage.getStore(), ...properties }, fn),
        get: () => storage.getStore(),
    };
}

// A type alias, not an interface, so that it is assignable to the `Record<string, unknown>` that `run` takes.
export type TraceProperties = {
    /** 32 lowercase hex characters. */
    traceId?: string;
    /** 16 lowercase hex characters. */
    spanId?: string;
};

/**
 * Reads the trace id and span id from an incoming `traceparent` header, as properties the sinks send as the
 * record's trace context. A missing or invalid header gives no properties.
 */
export function traceProperties(traceparent: string | readonly string[] | null | undefined): TraceProperties {
    const value = typeof traceparent === "string" ? traceparent : traceparent?.[0];
    const context = value === undefined ? undefined : parseTraceparent(value);
    return context === undefined ? {} : { traceId: context.traceId, spanId: context.spanId };
}

/** The part of a Node `IncomingMessage` the adapter reads. Express and Fastify's `request.raw` fit. */
export interface NodeRequest {
    method?: string;
    url?: string;
    headers: Record<string, string | string[] | undefined>;
    on(event: string, listener: (value?: unknown) => void): unknown;
}

/** The part of a Node `ServerResponse` the adapter writes. */
export interface NodeResponse {
    writeHead(status: number, headers: Record<string, string>): unknown;
    end(body?: Uint8Array): unknown;
}

/**
 * Adapts a web-standard handler, such as the one `createRelayHandler` returns, to Node's `(request, response)`,
 * for `node:http`, Express and Fastify. The body is passed on as a stream that has not been read, so mount it
 * before any body parser.
 */
export function toNodeHandler(
    handler: (request: Request) => Promise<Response>,
): (request: NodeRequest, response: NodeResponse) => Promise<void> {
    return async (incoming, outgoing) => {
        let stopped = false;
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                incoming.on("data", (chunk) => {
                    if (!stopped && chunk instanceof Uint8Array) controller.enqueue(chunk);
                });
                incoming.on("end", () => {
                    if (!stopped) controller.close();
                });
                incoming.on("error", (error) => {
                    if (!stopped) controller.error(error);
                });
            },
            // What still arrives of an upload that was cut short is discarded. Closing the connection instead
            // could reset it before the client has read the answer.
            cancel() {
                stopped = true;
            },
        });
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
            if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
        }
        const method = incoming.method ?? "GET";
        const hasBody = method !== "GET" && method !== "HEAD";
        const request = new Request(new URL(incoming.url ?? "/", `http://${headers.get("host") ?? "localhost"}`), {
            method,
            headers,
            ...(hasBody ? { body, duplex: "half" } : {}),
        });

        let response: Response;
        try {
            response = await handler(request);
        } catch {
            response = new Response(null, { status: 500 });
        }
        outgoing.writeHead(response.status, Object.fromEntries(response.headers));
        outgoing.end(response.body === null ? undefined : new Uint8Array(await response.arrayBuffer()));
    };
}
