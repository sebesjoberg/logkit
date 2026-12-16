import { getLogger } from "@logtape/logtape";
import type { Logger } from "@logtape/logtape";

export interface GlobalErrorHandlerOptions {
    /** Category of the logger the errors are written to. Default `["unhandled"]`. */
    category?: string | readonly string[];
    /** Records logged per window before the rest are only counted. Default 10. */
    maxErrors?: number;
    /** Length of the rate-limit window. Default 60000. */
    windowMs?: number;
    /** Skip the `"Script error."` a browser reports for errors in cross-origin scripts. Default true. */
    ignoreScriptError?: boolean;
    /** Where to listen. Default `window`. */
    target?: EventTarget;
}

interface CapturedError {
    kind: "error" | "unhandledrejection";
    message: string;
    source?: string;
    line?: number;
    column?: number;
    error?: unknown;
}

function describe(value: unknown): string {
    if (value instanceof Error) return value.message;
    if (typeof value === "string") return value;
    try {
        return JSON.stringify(value) ?? String(value);
    } catch {
        return String(value);
    }
}

function fromErrorEvent(event: Event): CapturedError {
    if (!(event instanceof ErrorEvent)) return { kind: "error", message: "Unknown error" };
    const captured: CapturedError = { kind: "error", message: event.message || describe(event.error) };
    if (event.filename) captured.source = event.filename;
    if (event.lineno) captured.line = event.lineno;
    if (event.colno) captured.column = event.colno;
    if (event.error !== null && event.error !== undefined) captured.error = event.error;
    return captured;
}

function fromRejectionEvent(event: Event): CapturedError {
    const reason: unknown = "reason" in event ? event.reason : undefined;
    return { kind: "unhandledrejection", message: describe(reason), error: reason };
}

function fingerprint(captured: CapturedError): string {
    return [captured.kind, captured.message, captured.source, captured.line, captured.column].join("|");
}

/**
 * Logs uncaught errors and unhandled promise rejections at `error` level.
 * Identical consecutive errors are collapsed and the total is rate-limited, so an error loop cannot flood the backend.
 * @returns A function that removes the listeners.
 */
export function installGlobalErrorHandlers(options: GlobalErrorHandlerOptions = {}): () => void {
    const target = options.target ?? (typeof window === "undefined" ? undefined : window);
    if (target === undefined) return () => {};
    const logger: Logger = getLogger(options.category ?? ["unhandled"]);
    const maxErrors = options.maxErrors ?? 10;
    const windowMs = options.windowMs ?? 60_000;
    const ignoreScriptError = options.ignoreScriptError ?? true;

    let logged = 0;
    let suppressed = 0;
    let lastFingerprint: string | undefined;
    let windowTimer: ReturnType<typeof setTimeout> | undefined;

    function closeWindow(): void {
        if (windowTimer !== undefined) clearTimeout(windowTimer);
        windowTimer = undefined;
        if (suppressed > 0) {
            logger.error("Suppressed {count} errors in the last {windowMs} ms", { count: suppressed, windowMs });
        }
        logged = 0;
        suppressed = 0;
        lastFingerprint = undefined;
    }

    function admit(captured: CapturedError): boolean {
        windowTimer ??= setTimeout(closeWindow, windowMs);
        const key = fingerprint(captured);
        if (key === lastFingerprint || logged >= maxErrors) {
            suppressed++;
            return false;
        }
        lastFingerprint = key;
        logged++;
        return true;
    }

    function report(captured: CapturedError): void {
        // A failure in here would raise another error event and loop.
        try {
            if (!admit(captured)) return;
            const { kind, message, ...fields } = captured;
            if (kind === "error") logger.error("Uncaught error: {message}", { message, ...fields });
            else logger.error("Unhandled promise rejection: {message}", { message, ...fields });
        } catch {
            return;
        }
    }

    function onError(event: Event): void {
        const captured = fromErrorEvent(event);
        if (ignoreScriptError && captured.message === "Script error." && captured.error === undefined) return;
        report(captured);
    }

    function onUnhandledRejection(event: Event): void {
        report(fromRejectionEvent(event));
    }

    target.addEventListener("error", onError);
    target.addEventListener("unhandledrejection", onUnhandledRejection);
    return () => {
        target.removeEventListener("error", onError);
        target.removeEventListener("unhandledrejection", onUnhandledRejection);
        try {
            closeWindow();
        } catch {
            return;
        }
    };
}
