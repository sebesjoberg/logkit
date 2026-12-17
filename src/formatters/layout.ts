// The console sink's default layout, shared with pretty(), which turns the same arguments into one string.
import type { LogLevel, LogRecord } from "../core/types.js";

const ansiColors: Record<LogLevel, string> = { debug: "90", info: "32", warn: "33", error: "31" };
const cssColors: Record<LogLevel, string> = { debug: "#8a8a8a", info: "#2e8b57", warn: "#b8860b", error: "#d1242f" };
const ansiDim = "2";

export function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

export function inBrowser(): boolean {
    return typeof document !== "undefined";
}

// Read from globalThis so that nothing is imported from node: and a runtime without `process` just has none.
export function readProcess(): Record<string, unknown> | undefined {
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

export function terminalHasColors(stream: "stdout" | "stderr"): boolean {
    const forced = readEnv("FORCE_COLOR");
    if (forced !== undefined) return forced !== "0" && forced !== "false";
    if (readEnv("NO_COLOR") !== undefined) return false;
    try {
        const target = readProcess()?.[stream];
        return isObject(target) && target.isTTY === true;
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
export function trailingArguments(properties: Record<string, unknown>): unknown[] {
    const { error, ...others } = properties;
    if (!(error instanceof Error)) return Object.keys(properties).length > 0 ? [properties] : [];
    return Object.keys(others).length > 0 ? [others, error] : [error];
}

/**
 * The arguments for a console method: the line, then the properties and the error as arguments of their own.
 * `css` styles the prefix with `%c` for developer tools, where otherwise `colored` paints it with ANSI codes.
 */
export function layOut(record: LogRecord, timestamps: boolean | "utc", colored: boolean, css: boolean): unknown[] {
    const time = timestamps === false ? undefined : clockTime(record.timestamp, timestamps === "utc");
    const level = record.level.toUpperCase().padEnd(5);
    const category = record.category.length > 0 ? `[${record.category.join(".")}]` : undefined;
    const trailing = trailingArguments(record.properties);

    if (colored && css) {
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
