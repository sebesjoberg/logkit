import { compareLogLevel, configure, getConsoleSink, isLogLevel, reset } from "@logtape/logtape";
import type { LogLevel, LogRecord, Sink } from "@logtape/logtape";
import { installGlobalErrorHandlers } from "./errors.js";
import type { GlobalErrorHandlerOptions } from "./errors.js";
import { getHttpSink } from "./http-sink.js";
import type { HttpSinkOptions } from "./http-sink.js";

export interface WebLoggingOptions {
    /** Console output and its minimum level (default `"debug"`); `false` turns it off. */
    console?: { level?: LogLevel } | false;
    /** HTTP sink options and its minimum level (default `"warning"`). Left out: nothing is sent. */
    http?: HttpSinkOptions & { level?: LogLevel };
    /**
     * `localStorage` key holding a level that replaces every sink's minimum level in this browser,
     * so verbose logging can be turned on for one user. Default `"web-logkit:level"`; `false` turns it off.
     */
    levelOverrideKey?: string | false;
    /** Options for the global error handlers; `false` leaves them uninstalled. */
    globalErrors?: GlobalErrorHandlerOptions | false;
}

export interface WebLogging {
    /** Sends what the HTTP sink has queued. Never rejects. */
    flush(): Promise<void>;
    /** Stores (or with `undefined` clears) the level override and applies it at once. */
    setLevelOverride(level: LogLevel | undefined): void;
    /** The level override currently in effect. */
    getLevelOverride(): LogLevel | undefined;
    /** Removes the error handlers, flushes the HTTP sink and resets LogTape. */
    dispose(): Promise<void>;
}

function readOverride(key: string | false): LogLevel | undefined {
    if (key === false) return undefined;
    // Reading localStorage throws in some privacy modes and sandboxed frames.
    try {
        const stored = localStorage.getItem(key);
        return stored !== null && isLogLevel(stored) ? stored : undefined;
    } catch {
        return undefined;
    }
}

function writeOverride(key: string | false, level: LogLevel | undefined): void {
    if (key === false) return;
    try {
        if (level === undefined) localStorage.removeItem(key);
        else localStorage.setItem(key, level);
    } catch {
        return;
    }
}

/**
 * Configures LogTape for a browser app: console sink, optional HTTP sink, a minimum level per sink,
 * a per-browser level override and the global error handlers. Replaces any existing LogTape configuration.
 */
export async function configureWebLogging(options: WebLoggingOptions = {}): Promise<WebLogging> {
    const overrideKey = options.levelOverrideKey ?? "web-logkit:level";
    let override = readOverride(overrideKey);

    function atLeast(sink: Sink, level: LogLevel): Sink {
        return (record: LogRecord) => {
            if (compareLogLevel(record.level, override ?? level) >= 0) sink(record);
        };
    }

    const consoleSink = getConsoleSink();
    const httpSink = options.http === undefined ? undefined : getHttpSink(options.http);
    const sinks: Record<string, Sink> = { meta: consoleSink };
    if (options.console !== false) sinks.console = atLeast(consoleSink, options.console?.level ?? "debug");
    if (httpSink !== undefined) sinks.http = atLeast(httpSink, options.http?.level ?? "warning");

    await configure({
        reset: true,
        sinks,
        loggers: [
            { category: [], sinks: Object.keys(sinks).filter((id) => id !== "meta"), lowestLevel: "trace" },
            // LogTape reports sink failures here; console only, so a failing HTTP sink cannot feed itself.
            { category: ["logtape", "meta"], sinks: ["meta"], parentSinks: "override", lowestLevel: "warning" },
        ],
    });

    const uninstall = options.globalErrors === false ? undefined : installGlobalErrorHandlers(options.globalErrors);

    return {
        flush: async () => {
            await httpSink?.flush();
        },
        setLevelOverride: (level) => {
            override = level;
            writeOverride(overrideKey, level);
        },
        getLevelOverride: () => override,
        dispose: async () => {
            uninstall?.();
            await httpSink?.flush();
            httpSink?.dispose();
            await reset();
        },
    };
}
