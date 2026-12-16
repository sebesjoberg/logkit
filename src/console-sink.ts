import type { LogLevel, LogRecord, Sink } from "./types.js";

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

const ansiColors: Record<LogLevel, string> = { debug: "90", info: "32", warn: "33", error: "31" };
const cssColors: Record<LogLevel, string> = { debug: "#8a8a8a", info: "#2e8b57", warn: "#b8860b", error: "#d1242f" };
const ansiDim = "2";

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

// Read from globalThis so that nothing is imported from node: and a runtime without `process` just has none.
function readProcess(): Record<string, unknown> | undefined {
    const candidate: unknown = Reflect.get(globalThis, "process");
    return isObject(candidate) ? candidate : undefined;
}

function readEnv(name: string): string | undefined {
    try {
        const env = readProcess()?.env;
        const value = isObject(env) ? env[name] : undefined;
        return typeof value === "string" && value !== "" ? value : undefined;
    } catch {
        // A runtime may refuse access to the environment.
        return undefined;
    }
}

function terminalHasColors(level: LogLevel): boolean {
    const forced = readEnv("FORCE_COLOR");
    if (forced !== undefined) return forced !== "0" && forced !== "false";
    if (readEnv("NO_COLOR") !== undefined) return false;
    try {
        // console.warn and console.error write to stderr, the other methods to stdout.
        const stream = readProcess()?.[level === "warn" || level === "error" ? "stderr" : "stdout"];
        return isObject(stream) && stream.isTTY === true;
    } catch {
        return false;
    }
}

function padded(value: number, length: number): string {
    return String(value).padStart(length, "0");
}

function clockTime(timestamp: number, utc: boolean): string {
    const date = new Date(timestamp);
    const parts = utc
        ? [date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()]
        : [date.getHours(), date.getMinutes(), date.getSeconds()];
    const time = parts.map((part) => padded(part, 2)).join(":");
    return `${time}.${padded(date.getMilliseconds(), 3)}${utc ? "Z" : ""}`;
}

function isPresent(part: string | undefined): part is string {
    return part !== undefined;
}

function paint(text: string, code: string): string {
    return `\u001B[${code}m${text}\u001B[0m`;
}

/** The properties as one object, and a caught error on its own so that the console prints its stack. */
function trailingArguments(properties: Record<string, unknown>): unknown[] {
    const { error, ...others } = properties;
    if (!(error instanceof Error)) return Object.keys(properties).length > 0 ? [properties] : [];
    return Object.keys(others).length > 0 ? [others, error] : [error];
}

function layOut(record: LogRecord, options: ConsoleSinkOptions): unknown[] {
    const inBrowser = typeof document !== "undefined";
    const colors = options.colors ?? "auto";
    const colored = colors === "auto" ? inBrowser || terminalHasColors(record.level) : colors;

    const timestamps = options.timestamps ?? !inBrowser;
    const time = timestamps === false ? undefined : clockTime(record.timestamp, timestamps === "utc");
    const level = record.level.toUpperCase().padEnd(5);
    const category = record.category.length > 0 ? `[${record.category.join(".")}]` : undefined;
    const trailing = trailingArguments(record.properties);

    if (colored && inBrowser) {
        const prefix = [time, level, category].filter(isPresent).join(" ").trimEnd();
        return ["%c%s%c %s", `color: ${cssColors[record.level]}`, prefix, "", record.message, ...trailing];
    }

    const parts = colored
        ? [
              time === undefined ? undefined : paint(time, ansiDim),
              paint(level, ansiColors[record.level]),
              category === undefined ? undefined : paint(category, ansiDim),
          ]
        : [time, level, category];
    const line = [...parts, record.message].filter(isPresent).join(" ");
    // With more arguments the console reads the first one as a format string, and the message is not one.
    return trailing.length > 0 ? ["%s", line, ...trailing] : [line];
}

/**
 * Writes records to the console with the method that matches the level, as
 * `12:30:01.123 WARN  [app.orders] Order 1042 is late { OrderId: 1042 }`. The properties are passed as an object,
 * so developer tools keep them expandable and Node inspects them.
 */
export function getConsoleSink(options: ConsoleSinkOptions = {}): Sink {
    return (record) => {
        const format = options.format;
        console[record.level](...(format === undefined ? layOut(record, options) : format(record)));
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

/** What a traced fetch without a logger, and `withSpan`, do with the first failure of a span sink. */
export function reportSpanSinkErrorToConsole(error: unknown): void {
    if (typeof console === "undefined") return;
    console.error("logkit: a span sink threw. Later failures of this sink are not reported.", error);
}

/** How `toNodeHandler` says why it answered 500 to a request it could not pass on. */
export function reportAdapterErrorToConsole(message: string): void {
    if (typeof console !== "undefined") console.error(message);
}
