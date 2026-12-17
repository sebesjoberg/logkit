import { reportSinkErrorToConsole } from "../sinks/console.js";
import { createRedactor } from "./redact.js";
import type { Redact } from "./redact.js";
import { renderTemplate } from "./render.js";
import { containRejection, logLevels } from "./types.js";
import type { FlushableSink, LogLevel, LogRecord } from "./types.js";

/** A category as one segment or a list of segments. */
export type Category = string | readonly string[];

/** A class or function whose `name` is used as a category segment. */
export type CategorySource = (abstract new (...args: never[]) => unknown) | ((...args: never[]) => unknown);

export interface SinkConfig {
    sink: FlushableSink;
    /** Records below this level are not passed to the sink. Default: the logger's `minLevel`. */
    minLevel?: LogLevel;
    /** Category prefixes the sink accepts, such as `["app", "orders"]`. Default: every category. */
    categories?: readonly Category[];
}

export interface LoggerOptions {
    /** Category of the root logger. Default none. */
    category?: Category;
    /** Where records go: a sink, or a sink with its own minimum level and category filter. Default none. */
    sinks?: readonly (FlushableSink | SinkConfig)[];
    /** Minimum level for sinks that set none. Default `"debug"`. */
    minLevel?: LogLevel;
    /**
     * Minimum level per category prefix, written with dots: `{ "app.orders": "debug" }`. The longest prefix that
     * matches a record's category replaces `minLevel` for it. A sink's own `minLevel` still applies as well.
     */
    levels?: Record<string, LogLevel>;
    /**
     * Properties for every record, such as the trace id of the request being handled. Called once for each
     * record that a sink accepts. Call-site properties and `with()` properties win over these. A provider that
     * throws adds nothing, and what it logs itself is discarded.
     */
    context?: () => Record<string, unknown> | undefined;
    /**
     * Hides values before a record reaches any sink, in the rendered message too. A list names property keys,
     * matched whole and without regard to case at any depth, whose values become `"[redacted]"`. A function is
     * called for every key and returns the value to log; returning the value it was given keeps it.
     */
    redact?: Redact;
    /**
     * Called with what a sink threw and the record it was handling. Default: the first failure of each sink is
     * written with `console.error`. Records logged from inside the callback do not go back to the failing sink.
     */
    onSinkError?: (error: unknown, record: LogRecord) => void;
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
    /**
     * A logger for a subcategory that writes to the same sinks and keeps the `with()` properties. A class or
     * function gives its `name`, or `"anonymous"` when it has none.
     */
    child(subcategory: Category | CategorySource): Logger;
    /**
     * A logger for the same category whose records also carry these properties. A property given at the call
     * site wins over one of the same name given here.
     */
    with(properties: Record<string, unknown>): Logger;
}

export type AsyncDisposeKey = SymbolConstructor extends { readonly asyncDispose: infer Key extends symbol }
    ? Key
    : never;

/** `await using` support, present where the compiler's `lib` knows `Symbol.asyncDispose`. */
export type AsyncDisposal = { [Key in AsyncDisposeKey]: () => Promise<void> };

export type RootLogger = Logger &
    AsyncDisposal & {
        /** Flushes every sink that has a `flush`. Never rejects. */
        flush(): Promise<void>;
        /**
         * Stops logging at once, flushes every sink, then disposes the sinks that have a `dispose`. Never
         * rejects. Further calls return the same promise.
         */
        dispose(): Promise<void>;
    };

interface Target {
    sink: FlushableSink;
    minLevel: LogLevel | undefined;
    categories: readonly (readonly string[])[] | undefined;
    busy: boolean;
    failureReported: boolean;
}

interface Scope {
    category: readonly string[];
    /** The level `levels` sets for the category, if any. */
    level: LogLevel | undefined;
    bound: Record<string, unknown> | undefined;
}

const anonymousCategory = "anonymous";

function nameOf(source: CategorySource): string {
    try {
        const name: unknown = source.name;
        return typeof name === "string" && name !== "" ? name : anonymousCategory;
    } catch {
        return anonymousCategory;
    }
}

function toSegments(category: Category | CategorySource | undefined): readonly string[] {
    if (category === undefined) return [];
    if (typeof category === "function") return [nameOf(category)];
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

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function rank(level: LogLevel): number {
    return logLevels.indexOf(level);
}

function entriesOf(layer: Record<string, unknown> | undefined): [string, unknown][] {
    if (layer === undefined) return [];
    try {
        return Object.entries(layer);
    } catch {
        return [];
    }
}

// Later layers win. A layer that cannot be read is left out.
function merge(...layers: (Record<string, unknown> | undefined)[]): Record<string, unknown> {
    return Object.fromEntries(layers.flatMap(entriesOf));
}

function levelFor(category: readonly string[], levels: Record<string, LogLevel> | undefined): LogLevel | undefined {
    if (levels === undefined) return undefined;
    const name = category.join(".");
    let best: string | undefined;
    for (const prefix of Object.keys(levels)) {
        const matches = name === prefix || name.startsWith(`${prefix}.`);
        if (matches && (best === undefined || prefix.length > best.length)) best = prefix;
    }
    return best === undefined ? undefined : levels[best];
}

// Older browsers have no Symbol.asyncDispose, so it is looked up instead of assumed.
export function addAsyncDispose<T extends object>(
    target: T,
    dispose: () => Promise<void>,
): asserts target is T & AsyncDisposal {
    const asyncDispose: unknown = Reflect.get(Symbol, "asyncDispose");
    if (typeof asyncDispose === "symbol") Object.defineProperty(target, asyncDispose, { value: dispose });
}

/**
 * Creates a logger that owns its sinks. Loggers created separately share nothing; `child()` and `with()` loggers
 * write to their root's sinks. For spans and a traced `fetch` as well, use `createTelemetry`.
 */
export function createLogger(options: LoggerOptions = {}): RootLogger {
    const defaultLevel = options.minLevel ?? "debug";
    const redactor = options.redact === undefined ? undefined : createRedactor(options.redact);
    const targets = (options.sinks ?? []).map((entry): Target => {
        const config = typeof entry === "function" ? { sink: entry } : entry;
        return {
            sink: config.sink,
            minLevel: config.minLevel,
            categories: config.categories?.map(toSegments),
            busy: false,
            failureReported: false,
        };
    });
    let disposal: Promise<void> | undefined;
    let building = false;

    function accepts(target: Target, level: LogLevel, scope: Scope): boolean {
        const floor =
            scope.level === undefined
                ? rank(target.minLevel ?? defaultLevel)
                : Math.max(rank(scope.level), rank(target.minLevel ?? "debug"));
        if (rank(level) < floor) return false;
        return target.categories?.some((prefix) => startsWith(scope.category, prefix)) ?? true;
    }

    function readContext(): Record<string, unknown> | undefined {
        if (options.context === undefined) return undefined;
        try {
            const context: unknown = options.context();
            return isObject(context) ? context : undefined;
        } catch {
            return undefined;
        }
    }

    function build(scope: Scope, level: LogLevel, template: string, callSite: Record<string, unknown>): LogRecord {
        // The provider, a redact function or a property getter may log; such a record would start over here.
        building = true;
        try {
            const context = readContext();
            const layered = context !== undefined || scope.bound !== undefined;
            const merged = layered ? merge(context, scope.bound, callSite) : callSite;
            const properties = redactor === undefined ? merged : redactor(merged);
            return {
                timestamp: Date.now(),
                level,
                category: scope.category,
                template,
                message: renderTemplate(template, properties),
                properties,
            };
        } finally {
            building = false;
        }
    }

    function reportFailure(target: Target, error: unknown, record: LogRecord): void {
        // A rejection arrives after `emit` has returned, so the sink is marked busy here too: what the callback
        // logs must not go back to the sink that just failed.
        const wasBusy = target.busy;
        target.busy = true;
        try {
            if (options.onSinkError !== undefined) {
                options.onSinkError(error, record);
            } else if (!target.failureReported) {
                target.failureReported = true;
                reportSinkErrorToConsole(error, record);
            }
        } catch {
            // Reporting a failure must not become a failure of the caller.
        } finally {
            target.busy = wasBusy;
        }
    }

    function emit(scope: Scope, level: LogLevel, template: string, properties: Record<string, unknown> = {}): void {
        if (disposal !== undefined || building) return;
        let record: LogRecord | undefined;
        for (const target of targets) {
            // A sink that logs while it handles a record does not get that record back, so it cannot recurse.
            if (target.busy || !accepts(target, level, scope)) continue;
            record ??= build(scope, level, template, properties);
            target.busy = true;
            const handled = record;
            try {
                // An `async` function is assignable to `Sink`, so what it returns may be a promise that rejects.
                containRejection(target.sink(record), (error) => reportFailure(target, error, handled));
            } catch (error) {
                reportFailure(target, error, record);
            } finally {
                target.busy = false;
            }
        }
    }

    function logError(scope: Scope, template: string, second: unknown, third: unknown): void {
        if (third === undefined && (second === undefined || isProperties(second))) {
            emit(scope, "error", template, second);
            return;
        }
        let properties: Record<string, unknown> = { error: second };
        try {
            properties = { ...(isProperties(third) ? third : undefined), error: second };
        } catch {
            // Properties that cannot be read are left out; the caught value is still logged.
        }
        emit(scope, "error", template, properties);
    }

    function loggerAt(category: readonly string[], bound: Record<string, unknown> | undefined): Logger {
        const scope: Scope = { category, level: levelFor(category, options.levels), bound };
        return {
            category,
            debug: (template, properties) => emit(scope, "debug", template, properties),
            info: (template, properties) => emit(scope, "info", template, properties),
            log: (template, properties) => emit(scope, "info", template, properties),
            warn: (template, properties) => emit(scope, "warn", template, properties),
            error: (template: string, second?: unknown, third?: unknown) => logError(scope, template, second, third),
            child: (subcategory) => loggerAt([...category, ...toSegments(subcategory)], bound),
            with: (properties) => loggerAt(category, merge(bound, properties)),
        };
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

    async function flushAndRelease(): Promise<void> {
        await flush();
        for (const { sink } of targets) {
            try {
                sink.dispose?.();
            } catch {
                continue;
            }
        }
    }

    function dispose(): Promise<void> {
        disposal ??= flushAndRelease();
        return disposal;
    }

    const logger = { ...loggerAt(toSegments(options.category), undefined), flush, dispose };
    addAsyncDispose(logger, dispose);
    return logger;
}
