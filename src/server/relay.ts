import { withoutTrailingSlashes } from "../otlp/mapping.js";
import type { OtlpAttributeValue } from "../otlp/mapping.js";

/**
 * What `identify` answers: a plain object of the attributes the server stamps on everything in the batch, or a
 * `Response` to refuse the request with (a 429 from a rate limiter, for example). Anything else refuses it with
 * 401, so that `session && { ... }` refuses a caller without a session.
 */
export type RelayIdentity = Record<string, OtlpAttributeValue> | Response | null | undefined | false;

/**
 * A web-standard request handler. The optional second argument is where a platform's per-request `waitUntil`
 * goes; any other value a framework passes there is ignored.
 */
export type RelayHandler = (request: Request, context?: unknown) => Promise<Response>;

export interface RelayForwardSettings {
    otlpEndpoint: string;
    headers?: () => Record<string, string> | Promise<Record<string, string>>;
    fetch?: typeof fetch;
    timeoutMs?: number;
}

export interface RelaySettings {
    identify: (request: Request) => RelayIdentity | Promise<RelayIdentity>;
    maxBodyBytes?: number;
    waitUntil?: (delivery: Promise<void>) => void;
    onError?: (error: unknown, request: Request) => void;
}

/** What to do with a body: refuse it with `error` as the 400 answer, or deliver it. */
export type RelayPlan = { ok: false; error: object } | { ok: true; deliver: () => void | Promise<void> };

const acceptedTypes = new Set(["application/json", "text/plain"]);

function status(code: number, headers?: Record<string, string>): Response {
    return new Response(null, { status: code, headers });
}

// Only an object literal counts: a class instance, such as a Response from another realm, is not attributes.
function isAttributes(value: unknown): value is Record<string, OtlpAttributeValue> {
    if (typeof value !== "object" || value === null) return false;
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function platformWaitUntil(context: unknown): ((delivery: Promise<void>) => void) | undefined {
    if (typeof context !== "object" || context === null) return undefined;
    const waitUntil: unknown = Reflect.get(context, "waitUntil");
    // Called on the context: a platform's method reads `this`.
    return typeof waitUntil === "function" ? (delivery) => void waitUntil.call(context, delivery) : undefined;
}

// Reads the body as text and stops at the cap. Returns undefined for a larger body.
async function readText(request: Request, maxBytes: number): Promise<string | undefined> {
    if (Number(request.headers.get("content-length")) > maxBytes) return undefined;
    if (request.body === null) return "";

    // A chunked body has no Content-Length, so the bytes are counted as they arrive.
    const reader = request.body.getReader();
    const decoder = new TextDecoder();
    let received = 0;
    let text = "";
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > maxBytes) {
            // Not awaited: some runtimes do not settle it while the client is still sending.
            reader.cancel().catch(() => {});
            return undefined;
        }
        text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
}

/** Posts one OTLP/HTTP JSON request to `path` under the collector's base URL. Rejects unless it is accepted. */
export async function postOtlp(settings: RelayForwardSettings, path: string, payload: unknown): Promise<void> {
    const fetchFn = settings.fetch ?? globalThis.fetch;
    const url = `${withoutTrailingSlashes(settings.otlpEndpoint)}/${path}`;
    const response = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(await settings.headers?.()) },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(settings.timeoutMs ?? 10_000),
    });
    // The answer is not read, and an unread body would hold the connection.
    response.body?.cancel().catch(() => {});
    if (!response.ok) throw new Error(`logkit relay: the collector answered ${response.status} for ${url}`);
}

export function createRelay(
    settings: RelaySettings,
    plan: (body: string, attributes: Record<string, OtlpAttributeValue>, request: Request) => RelayPlan,
): RelayHandler {
    const maxBodyBytes = settings.maxBodyBytes ?? 65_536;

    function report(error: unknown, request: Request): void {
        try {
            settings.onError?.(error, request);
        } catch {
            // Reporting a failure must not become a failure of the request.
        }
    }

    return async (request, context) => {
        if (request.method !== "POST") return status(405, { Allow: "POST" });
        const [type = ""] = (request.headers.get("content-type") ?? "").split(";");
        if (!acceptedTypes.has(type.trim().toLowerCase())) return status(415);

        let identity: RelayIdentity;
        try {
            identity = await settings.identify(request);
        } catch (error) {
            report(error, request);
            return status(500);
        }
        if (identity instanceof Response) return identity;
        if (!isAttributes(identity)) return status(401);

        let body: string | undefined;
        try {
            body = await readText(request, maxBodyBytes);
        } catch {
            return status(400);
        }
        if (body === undefined) return status(413);

        const planned = plan(body, identity, request);
        if (!planned.ok) return Response.json(planned.error, { status: 400 });

        // Started in a promise callback so that a callback that throws at once is reported like one that rejects.
        const settled = Promise.resolve()
            .then(planned.deliver)
            .catch((error: unknown) => report(error, request));
        try {
            (platformWaitUntil(context) ?? settings.waitUntil)?.(settled);
        } catch (error) {
            report(error, request);
        }
        return status(204);
    };
}
