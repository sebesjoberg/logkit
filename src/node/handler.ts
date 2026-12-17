import { reportAdapterErrorToConsole } from "../sinks/console.js";

/** The part of a Node `IncomingMessage` the adapter reads. Express and Fastify's `request.raw` fit. */
export interface NodeRequest {
    method?: string;
    url?: string;
    headers: Record<string, string | string[] | undefined>;
    /** True once the body has been read to its end, as a body parser leaves it. */
    readableEnded?: boolean;
    on(event: string, listener: (value?: unknown) => void): unknown;
    pause(): unknown;
    resume(): unknown;
    destroy(): unknown;
}

/** The part of a Node `ServerResponse` the adapter writes. */
export interface NodeResponse {
    headersSent?: boolean;
    writeHead(status: number, headers: Record<string, string>): unknown;
    end(body?: Uint8Array | string): unknown;
}

// After the answer, a body the handler did not read is still taken off the wire, up to this much, so that an
// ordinary small request leaves the connection usable. A longer upload is left unread, and the connection is
// closed after this long: closing it at once can reset it before the client has read the answer.
const drainBytes = 65_536;
const drainMs = 1000;

const bodyAlreadyRead =
    "logkit: the request body was read before toNodeHandler got it. Mount it before any body parser.";

function plain(status: number, text?: string): Response {
    return new Response(text, { status, headers: text === undefined ? {} : { "Content-Type": "text/plain" } });
}

/**
 * Adapts a web-standard handler, such as the one `createRelayHandler` returns, to Node's `(request, response)`,
 * for `node:http`, Express and Fastify. The body is passed on as a stream that has not been read, so mount it
 * before any body parser: after one, a request with a body is answered 500. The returned function never
 * rejects and always answers: 400 to a request it cannot represent, 405 to a method `Request` does not take,
 * and 500 when the handler throws. Of a body the handler did not read to its end, up to 64 KiB is discarded
 * after the answer; when more is on its way the connection is closed a second later.
 */
export function toNodeHandler(
    handler: (request: Request) => Promise<Response>,
): (request: NodeRequest, response: NodeResponse) => Promise<void> {
    return async (incoming, outgoing) => {
        let ended = incoming.readableEnded === true;
        let released = false;
        let unread = drainBytes;
        let feed: ReadableStreamDefaultController<Uint8Array> | undefined;

        incoming.on("data", (chunk) => {
            if (!(chunk instanceof Uint8Array)) return;
            if (released) {
                unread -= chunk.byteLength;
                if (unread < 0) incoming.pause();
            } else if (feed !== undefined) {
                feed.enqueue(chunk);
                // Backpressure: nothing more is read from the socket until the handler asks for it.
                if ((feed.desiredSize ?? 0) <= 0) incoming.pause();
            }
        });
        incoming.on("end", () => {
            ended = true;
            if (!released) feed?.close();
        });
        incoming.on("error", (error) => {
            ended = true;
            if (!released) feed?.error(error);
        });
        incoming.pause();

        async function respond(): Promise<Response> {
            const method = incoming.method ?? "GET";
            const hasBody = method !== "GET" && method !== "HEAD";
            let url: URL;
            const headers = new Headers();
            try {
                for (const [name, value] of Object.entries(incoming.headers)) {
                    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
                }
                url = new URL(`http://${headers.get("host") ?? "localhost"}${incoming.url ?? "/"}`);
            } catch {
                return plain(400);
            }
            if (hasBody && ended && headers.get("content-length") !== "0") {
                reportAdapterErrorToConsole(bodyAlreadyRead);
                return plain(500, bodyAlreadyRead);
            }
            const body = new ReadableStream<Uint8Array>({
                start(controller) {
                    feed = controller;
                    if (ended) controller.close();
                },
                pull() {
                    incoming.resume();
                },
                cancel() {
                    released = true;
                    incoming.pause();
                },
            });
            let request: Request;
            try {
                request = new Request(url, { method, headers, ...(hasBody ? { body, duplex: "half" } : {}) });
            } catch {
                return plain(405);
            }
            return handler(request);
        }

        let response: Response;
        let payload: Uint8Array | undefined;
        try {
            response = await respond();
            payload = response.body === null ? undefined : new Uint8Array(await response.arrayBuffer());
        } catch {
            response = plain(500);
            payload = undefined;
        }
        released = true;
        try {
            if (outgoing.headersSent !== true)
                outgoing.writeHead(response.status, Object.fromEntries(response.headers));
            outgoing.end(payload);
        } catch {
            incoming.destroy();
            return;
        }
        if (ended) return;
        const timer = setTimeout(() => incoming.destroy(), drainMs);
        incoming.on("close", () => clearTimeout(timer));
        incoming.resume();
    };
}
