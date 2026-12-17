import type { LogRecord, Sink } from "../core/types.js";
import { inBrowser, layOut, terminalHasColors } from "../formatters/layout.js";

export interface ConsoleSinkOptions {
    /**
     * Starts each line with the time: `true` gives the local time as `HH:MM:SS.mmm`, `"utc"` the UTC time as
     * `HH:MM:SS.mmmZ`, where the `Z` keeps it from being read as local. Default: `true` outside a browser, `false`
     * in a browser, where developer tools show the time themselves.
     */
    timestamps?: boolean | "utc";
    /**
     * Colours the time, level and category. `"auto"` (default) colours in a browser, and in a terminal when the
     * stream is a TTY, unless `NO_COLOR` is set; `FORCE_COLOR` turns colours on without a TTY and off with `0`.
     */
    colors?: boolean | "auto";
    /** Replaces the layout: returns the arguments for the console method of the record's level. */
    format?: (record: LogRecord) => unknown[];
}

/**
 * Writes records to the console with the method that matches the level, as
 * `12:30:01.123 WARN  [app.orders] Order 1042 is late { OrderId: 1042 }`. The properties are passed as an object,
 * so developer tools keep them expandable and Node inspects them.
 */
export function getConsoleSink(options: ConsoleSinkOptions = {}): Sink {
    return (record) => {
        const format = options.format;
        if (format !== undefined) return console[record.level](...format(record));
        const browser = inBrowser();
        const colors = options.colors ?? "auto";
        // console.warn and console.error write to stderr, the other methods to stdout.
        const stream = record.level === "warn" || record.level === "error" ? "stderr" : "stdout";
        const colored = colors === "auto" ? browser || terminalHasColors(stream) : colors;
        const timestamps = options.timestamps ?? !browser;
        console[record.level](...layOut(record, timestamps, colored, browser));
    };
}

/** What the logger does with a sink failure when it was given no `onSinkError`. */
export function reportSinkErrorToConsole(error: unknown, record: LogRecord): void {
    // A runtime without a console must not turn a sink failure into a throw.
    if (typeof console === "undefined") return;
    console.error(
        `logkit: a sink threw on a record of category "${record.category.join(".")}". ` +
            "Later failures of this sink are not reported; pass onSinkError to handle them.",
        error,
    );
}

/** What a traced fetch without a logger does with the first failure of a span sink. */
export function reportSpanSinkErrorToConsole(error: unknown): void {
    if (typeof console === "undefined") return;
    console.error("logkit: a span sink threw. Later failures of this sink are not reported.", error);
}

/** How `toNodeHandler` says why it answered 500 to a request it could not pass on. */
export function reportAdapterErrorToConsole(message: string): void {
    if (typeof console !== "undefined") console.error(message);
}
