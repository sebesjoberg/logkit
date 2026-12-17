import type { LogRecord, Sink, TextFormatter } from "../core/types.js";
import { inBrowser, layOut, terminalHasColors } from "../formatters/layout.js";

export interface ConsoleSinkOptions {
    /**
     * Starts each line with the time: `true` gives the local time as `HH:MM:SS.mmm`, `"utc"` the UTC time as
     * `HH:MM:SS.mmmZ`, where the `Z` keeps it from being read as local. Default: `true` outside a browser, `false`
     * in a browser, where developer tools show the time themselves. Not used with a `formatter`.
     */
    timestamps?: boolean | "utc";
    /**
     * Colours the time, level and category. `"auto"` (default) colours in a browser, and in a terminal when the
     * stream is a TTY, unless `NO_COLOR` is set; `FORCE_COLOR` turns colours on without a TTY and off with `0`.
     * Not used with a `formatter`.
     */
    colors?: boolean | "auto";
    /**
     * Replaces the layout with one string of text per record, such as `jsonLines()` for a log scraper or
     * `pretty()` for a terminal. Every level is then written with `console.log`, so in Node all lines go to
     * stdout. Without one, the properties and the error stay arguments of their own, which developer tools keep
     * expandable.
     */
    formatter?: TextFormatter;
}

/**
 * Writes records to the console with the method that matches the level, as
 * `12:30:01.123 WARN  [app.orders] Order 1042 is late { OrderId: 1042 }`. The properties are passed as an object,
 * so developer tools keep them expandable and Node inspects them. With a `formatter`, it writes the formatter's
 * line with `console.log` instead, at every level.
 */
export function getConsoleSink(options: ConsoleSinkOptions = {}): Sink {
    return (record) => {
        const formatter = options.formatter;
        // "%s" keeps a % in the line from being read as a format specifier.
        if (formatter !== undefined) return console.log("%s", formatter(record));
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
