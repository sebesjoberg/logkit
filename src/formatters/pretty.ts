import { toJsonSafe } from "../core/serialize.js";
import type { TextFormatter } from "../core/types.js";
import { inBrowser, isObject, layOut, readProcess, terminalHasColors } from "./layout.js";

export interface PrettyOptions {
    /**
     * Starts each line with the time: `true` gives the local time as `HH:MM:SS.mmm`, `"utc"` the UTC time as
     * `HH:MM:SS.mmmZ`, where the `Z` keeps it from being read as local. Default: `true` outside a browser, `false`
     * in a browser.
     */
    timestamps?: boolean | "utc";
    /**
     * Colours the time, level and category with ANSI codes. `"auto"` (default) colours when stdout is a terminal,
     * where the console sink writes the lines of a formatter, unless `NO_COLOR` is set; `FORCE_COLOR` turns
     * colours on without a terminal and off with `0`. In a browser `"auto"` does not colour: a string cannot carry
     * the styles of developer tools.
     */
    colors?: boolean | "auto";
}

type FormatWithOptions = (options: { colors: boolean }, ...args: unknown[]) => string;

// Node's own util.formatWithOptions, which console.log uses, so that properties and errors read as the default
// layout prints them. It is looked up at call time, without an import from node:, so a browser simply has none.
function findNodeFormat(): FormatWithOptions | undefined {
    try {
        const process = readProcess();
        const util: unknown =
            typeof process?.getBuiltinModule === "function" ? process.getBuiltinModule("node:util") : undefined;
        const format = isObject(util) ? util.formatWithOptions : undefined;
        return typeof format === "function" ? format.bind(util) : undefined;
    } catch {
        return undefined;
    }
}

// Where there is no Node: the line as it is, an error as its stack, anything else as JSON.
function plainText(value: unknown): string {
    if (typeof value === "string") return value;
    if (value instanceof Error) return value.stack ?? String(value);
    return JSON.stringify(toJsonSafe(value));
}

/**
 * The console sink's layout as text, for a person at a terminal:
 * `12:30:01.123 WARN  [app.orders] Order 1042 is late { OrderId: 1042 }`. In Node the properties and a caught
 * error read exactly as the console sink without a formatter prints them; elsewhere the properties are written as
 * JSON and the error as its stack. The text is not always one line: Node breaks a large properties object over
 * several, and an error's stack has a line per frame. For a tool that reads one record per line, use
 * `jsonLines()`. In a browser, `getConsoleSink()` without a formatter is the better choice, because it keeps the
 * properties expandable in developer tools.
 */
export function pretty(options: PrettyOptions = {}): TextFormatter {
    return (record) => {
        const browser = inBrowser();
        const colors = options.colors ?? "auto";
        const colored = colors === "auto" ? !browser && terminalHasColors("stdout") : colors;
        const args = layOut(record, options.timestamps ?? !browser, colored, false);
        const format = findNodeFormat();
        if (format !== undefined) return format({ colors: colored }, ...args);
        // With more than one argument, the first is "%s" and the line comes after it.
        return (args.length > 1 ? args.slice(1) : args).map(plainText).join(" ");
    };
}
