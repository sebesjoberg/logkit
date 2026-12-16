import type { SendOutcome, Transport } from "./batcher.js";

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
