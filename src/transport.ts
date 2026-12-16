import type { SendOutcome, Transport } from "./batcher.js";
import type { BatchingSink } from "./sink.js";

export interface TransportOptions {
    /** Where batches are posted. */
    url: string;
    /** Extra request headers, evaluated for every request (an antiforgery token, for example). */
    headers?: () => Record<string, string>;
    /** Replaces the global `fetch`. */
    fetch?: typeof fetch;
}

export interface FetchTransportConfig extends TransportOptions {
    /** Beacons carry `application/json` when true, and the CORS-safelisted `text/plain` otherwise. */
    beaconAsJson: boolean;
}

function isRetryable(status: number): boolean {
    return status >= 500 || status === 408 || status === 429;
}

export function createFetchTransport(config: FetchTransportConfig): Transport {
    async function send(body: string): Promise<SendOutcome> {
        try {
            const fetchFn = config.fetch ?? globalThis.fetch;
            const response = await fetchFn(config.url, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...config.headers?.() },
                body,
                keepalive: true,
            });
            if (response.ok) return "ok";
            return isRetryable(response.status) ? "retry" : "drop";
        } catch {
            return "retry";
        }
    }

    function sendBeacon(body: string): boolean {
        // A beacon cannot carry custom headers, so a sink that needs them goes straight to keepalive fetch.
        if (config.headers !== undefined) return false;
        if (typeof navigator === "undefined" || typeof navigator.sendBeacon !== "function") return false;
        try {
            const payload = config.beaconAsJson ? new Blob([body], { type: "application/json" }) : body;
            return navigator.sendBeacon(config.url, payload);
        } catch {
            return false;
        }
    }

    function sendOnPageHide(body: string): void {
        if (!sendBeacon(body)) void send(body);
    }

    return { send, sendOnPageHide };
}

function canBeFetched(options: TransportOptions): boolean {
    // Whatever has a location resolves a relative URL against it: a page, a worker, and Deno started with
    // --location. A caller's own fetch may resolve it as well.
    return options.fetch !== undefined || typeof location !== "undefined" || URL.canParse(options.url);
}

/**
 * Wraps a network sink so that a relative URL with nothing to resolve it against, as when a module written for
 * the browser is evaluated on a server, costs no requests and no retries: the first record throws an error that
 * says so, which the logger reports, and every record is discarded.
 */
export function withFetchableUrl<R>(sink: BatchingSink<R>, options: TransportOptions): BatchingSink<R> {
    let fetchable: boolean | undefined;
    function write(record: R): void {
        if (fetchable === undefined) {
            fetchable = canBeFetched(options);
            if (!fetchable) {
                throw new Error(
                    `logkit: the sink's URL "${options.url}" is relative and this is not a page, so there is nothing ` +
                        "to resolve it against. Its records are discarded. On a server, give the sink an absolute " +
                        "URL or leave the sink out.",
                );
            }
        }
        if (fetchable) sink(record);
    }
    return Object.assign(write, { flush: sink.flush, dispose: sink.dispose });
}
