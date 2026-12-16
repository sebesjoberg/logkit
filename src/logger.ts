import { installGlobalErrorHandlers } from "./errors.js";
import type { GlobalErrorHandlerOptions } from "./errors.js";
import { renderTemplate } from "./render.js";
import { isLogLevel, logLevels } from "./types.js";
import type { FlushableSink, LogLevel, LogRecord } from "./types.js";

/** A category as one segment or a list of segments. */
export type Category = string | readonly string[];

export interface SinkConfig {
    sink: FlushableSink;
    /** Records below this level are not passed to the sink. Default: the logger's `minLevel`. */
    minLevel?: LogLevel;
    /** Category prefixes the sink accepts, such as `["app", "orders"]`. Default: every category. */
    categories?: readonly Category[];
}

export interface GlobalErrorCaptureOptions extends GlobalErrorHandlerOptions {
    /** Subcategory the errors are logged under. Default `"unhandled"`. */
    category?: Category;
}

export interface LoggerOptions {
    /** Category of the root logger. Default none. */
    category?: Category;
    /** Where records go: a sink, or a sink with its own minimum level and category filter. */
    sinks: readonly (FlushableSink | SinkConfig)[];
    /** Minimum level for sinks that set none. Default `"debug"`. */
    minLevel?: LogLevel;
    /**
     * `localStorage` key holding a level that replaces every sink's minimum level in this browser,
     * so verbose logging can be turned on for one user. Default `"web-logkit:level"`; `false` turns it off.
     */
    levelOverrideKey?: string | false;
    /**
     * Logs uncaught errors and unhandled promise rejections through this logger. Default `true`;
     * outside a browser there is nothing to listen to and it does nothing.
     */
    captureGlobalErrors?: boolean | GlobalErrorCaptureOptions;
}

export interface Logger {
    readonly category: readonly string[];
    debug(template: string, properties?: Record<string, unknown>): void;
    info(template: string, properties?: Record<string, unknown>): void;
    /** Same as `info`; mirrors `console.log`. */
    log(template: string, properties?: Record<string, unknown>): void;
    warn(template: string, properties?: Record<string, unknown>): void;
    error(template: string, properties?: Record<string, unknown>): void;
    /** Logs a caught value, which is stored as the `error` property. */
    error(template: string, error: unknown, properties?: Record<string, unknown>): void;
    /** A logger for a subcategory that writes to the same sinks. */
    child(subcategory: Category): Logger;
}

export interface RootLogger extends Logger {
    /** Flushes every sink that has a `flush`. Never rejects. */
    flush(): Promise<void>;
    /** Removes the global error handlers, disposes every sink that has a `dispose` and stops logging. */
    dispose(): void;
    /** Stores (or with `undefined` clears) the level override and applies it at once. */
    setLevelOverride(level: LogLevel | undefined): void;
    /** The level override currently in effect. */
    getLevelOverride(): LogLevel | undefined;
}

interface Target {
    sink: FlushableSink;
    minLevel: LogLevel;
    categories: readonly (readonly string[])[] | undefined;
    busy: boolean;
}

function toSegments(category: Category | undefined): readonly string[] {
    if (category === undefined) return [];
    return typeof category === "string" ? [category] : category;
}

function startsWith(category: readonly string[], prefix: readonly string[]): boolean {
    return prefix.length <= category.length && prefix.every((segment, index) => segment === category[index]);
}

function isProperties(value: unknown): value is Record<string, unknown> {
    if (typeof value !== "object" || value === null) return false;
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function readOverride(key: string | false): LogLevel | undefined {
    if (key === false) return undefined;
    // Reading localStorage throws in some privacy modes and sandboxed frames, and outside a browser.
    try {
        const stored = localStorage.getItem(key);
        return isLogLevel(stored) ? stored : undefined;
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
 * Creates a logger that owns its sinks. Loggers created separately share nothing; `child()` loggers write to
 * their root's sinks.
 */
export function createLogger(options: LoggerOptions): RootLogger {
    const overrideKey = options.levelOverrideKey ?? "web-logkit:level";
    const defaultLevel = options.minLevel ?? "debug";
    const targets = options.sinks.map((entry): Target => {
        const config = typeof entry === "function" ? { sink: entry } : entry;
        return {
            sink: config.sink,
            minLevel: config.minLevel ?? defaultLevel,
            categories: config.categories?.map(toSegments),
            busy: false,
        };
    });
    let override = readOverride(overrideKey);
    let disposed = false;

    function accepts(target: Target, level: LogLevel, category: readonly string[]): boolean {
        if (logLevels.indexOf(level) < logLevels.indexOf(override ?? target.minLevel)) return false;
        return target.categories?.some((prefix) => startsWith(category, prefix)) ?? true;
    }

    function emit(
        category: readonly string[],
        level: LogLevel,
        template: string,
        properties: Record<string, unknown> = {},
    ): void {
        if (disposed) return;
        let record: LogRecord | undefined;
        for (const target of targets) {
            // A sink that logs while it handles a record does not get that record back, so it cannot recurse.
            if (target.busy || !accepts(target, level, category)) continue;
            target.busy = true;
            try {
                record ??= {
                    timestamp: Date.now(),
                    level,
                    category,
                    template,
                    message: renderTemplate(template, properties),
                    properties,
                };
                target.sink(record);
            } catch {
                // A failing sink must not break the caller or the other sinks.
            } finally {
                target.busy = false;
            }
        }
    }

    function logError(category: readonly string[], template: string, second: unknown, third: unknown): void {
        if (third === undefined && (second === undefined || isProperties(second))) {
            emit(category, "error", template, second);
            return;
        }
        let properties: Record<string, unknown> = { error: second };
        try {
            properties = { ...(isProperties(third) ? third : undefined), error: second };
        } catch {
            // Properties that cannot be read are left out; the caught value is still logged.
        }
        emit(category, "error", template, properties);
    }

    function loggerAt(category: readonly string[]): Logger {
        return {
            category,
            debug: (template, properties) => emit(category, "debug", template, properties),
            info: (template, properties) => emit(category, "info", template, properties),
            log: (template, properties) => emit(category, "info", template, properties),
            warn: (template, properties) => emit(category, "warn", template, properties),
            error: (template: string, second?: unknown, third?: unknown) => logError(category, template, second, third),
            child: (subcategory) => loggerAt([...category, ...toSegments(subcategory)]),
        };
    }

    const root = loggerAt(toSegments(options.category));
    const capture = options.captureGlobalErrors ?? true;
    let uninstall: (() => void) | undefined;
    if (capture !== false) {
        const captureOptions = capture === true ? {} : capture;
        uninstall = installGlobalErrorHandlers(root.child(captureOptions.category ?? "unhandled"), captureOptions);
    }

    async function flush(): Promise<void> {
        await Promise.all(
            targets.map(async ({ sink }) => {
                try {
                    await sink.flush?.();
                } catch {
                    return;
                }
            }),
        );
    }

    function dispose(): void {
        uninstall?.();
        uninstall = undefined;
        disposed = true;
        for (const { sink } of targets) {
            try {
                sink.dispose?.();
            } catch {
                continue;
            }
        }
    }

    return {
        ...root,
        flush,
        dispose,
        setLevelOverride: (level) => {
            override = level;
            writeOverride(overrideKey, level);
        },
        getLevelOverride: () => override,
    };
}
