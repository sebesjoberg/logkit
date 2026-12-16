/** Property keys to hide, or a function that returns the value to log for a key. */
export type Redact = readonly string[] | ((key: string, value: unknown) => unknown);

export type Redactor = (properties: Record<string, unknown>) => Record<string, unknown>;

type Replace = (key: string, value: unknown) => unknown;

interface Walk {
    replace: Replace;
    active: Set<object>;
    done: Map<object, unknown>;
}

const redactedMarker = "[redacted]";
const circularMarker = "[Circular]";
const truncatedMarker = "[Truncated]";
const unserializableMarker = "[Unserializable]";
// Deep enough for any real payload, shallow enough that a hostile structure cannot exhaust the stack.
const maxDepth = 32;

function toReplace(redact: Redact): Replace {
    if (typeof redact === "function") {
        return (key, value) => {
            try {
                return redact(key, value);
            } catch {
                return redactedMarker;
            }
        };
    }
    const keys = new Set(redact.map((key) => key.toLowerCase()));
    return (key, value) => (keys.has(key.toLowerCase()) ? redactedMarker : value);
}

// Values the serializer writes as one string have no keys to hide.
function isOpaque(value: object): boolean {
    return (
        value instanceof Date ||
        (typeof URL !== "undefined" && value instanceof URL) ||
        (typeof Node !== "undefined" && value instanceof Node) ||
        ArrayBuffer.isView(value) ||
        value instanceof ArrayBuffer
    );
}

function redactEntry(key: string, value: unknown, walk: Walk, depth: number): unknown {
    const replaced = walk.replace(key, value);
    return Object.is(replaced, value) ? redactValue(value, walk, depth) : replaced;
}

function redactItems(items: Iterable<unknown>, walk: Walk, depth: number): unknown[] | undefined {
    const result: unknown[] = [];
    let changed = false;
    for (const item of items) {
        const redacted = redactValue(item, walk, depth);
        changed ||= !Object.is(redacted, item);
        result.push(redacted);
    }
    return changed ? result : undefined;
}

function redactMap(map: Map<unknown, unknown>, walk: Walk, depth: number): Map<unknown, unknown> {
    const result = new Map<unknown, unknown>();
    let changed = false;
    for (const [key, value] of map) {
        const redacted =
            typeof key === "string" ? redactEntry(key, value, walk, depth) : redactValue(value, walk, depth);
        changed ||= !Object.is(redacted, value);
        result.set(key, redacted);
    }
    return changed ? result : map;
}

function redactFields(value: object, walk: Walk, depth: number): [string, unknown][] | undefined {
    const fields: [string, unknown][] = [];
    let changed = false;
    for (const key of Object.keys(value)) {
        let field: unknown;
        try {
            field = Reflect.get(value, key);
        } catch {
            fields.push([key, unserializableMarker]);
            changed = true;
            continue;
        }
        const redacted = redactEntry(key, field, walk, depth);
        changed ||= !Object.is(redacted, field);
        fields.push([key, redacted]);
    }
    return changed ? fields : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hidden(value: unknown): PropertyDescriptor {
    return { value, enumerable: false, writable: true, configurable: true };
}

// The copy stays an Error, so sinks still serialize its name, message and stack.
function redactError(error: Error, walk: Walk, depth: number): Error {
    const fields = redactFields(error, walk, depth);
    const cause = error.cause === undefined ? undefined : redactEntry("cause", error.cause, walk, depth);
    if (fields === undefined && Object.is(cause, error.cause)) return error;

    const prototype: unknown = Object.getPrototypeOf(error);
    const copy: Error = Object.create(typeof prototype === "object" ? prototype : Error.prototype);
    Object.defineProperty(copy, "message", hidden(error.message));
    if (Object.hasOwn(error, "name")) Object.defineProperty(copy, "name", hidden(error.name));
    if (typeof error.stack === "string") Object.defineProperty(copy, "stack", hidden(error.stack));
    if (cause !== undefined) Object.defineProperty(copy, "cause", hidden(cause));
    const own = fields ?? Object.keys(error).map((key): [string, unknown] => [key, Reflect.get(error, key)]);
    for (const [key, field] of own) Object.defineProperty(copy, key, { ...hidden(field), enumerable: true });
    return copy;
}

function redactObject(value: object, walk: Walk, depth: number): unknown {
    if (value instanceof Error) return redactError(value, walk, depth);
    if (Array.isArray(value)) return redactItems(value, walk, depth) ?? value;
    if (value instanceof Set) {
        const items = redactItems(value, walk, depth);
        return items === undefined ? value : new Set(items);
    }
    if (value instanceof Map) return redactMap(value, walk, depth);
    const fields = redactFields(value, walk, depth);
    return fields === undefined ? value : Object.fromEntries(fields);
}

// Returns the value itself when nothing below it was replaced, so untouched values keep their identity.
function redactValue(value: unknown, walk: Walk, depth: number): unknown {
    if (typeof value !== "object" || value === null || isOpaque(value)) return value;
    if (walk.active.has(value)) return circularMarker;
    if (walk.done.has(value)) return walk.done.get(value);
    if (depth >= maxDepth) return truncatedMarker;
    walk.active.add(value);
    let result: unknown;
    try {
        result = redactObject(value, walk, depth + 1);
    } catch {
        result = unserializableMarker;
    } finally {
        walk.active.delete(value);
    }
    walk.done.set(value, result);
    return result;
}

/** Builds the function that replaces redacted values in a record's properties. It never throws. */
export function createRedactor(redact: Redact): Redactor {
    const replace = toReplace(redact);
    return (properties) => {
        try {
            const result = redactValue(properties, { replace, active: new Set(), done: new Map() }, 0);
            return isRecord(result) ? result : {};
        } catch {
            // Properties that cannot be walked are left out: an unredacted record must not reach a sink.
            return {};
        }
    };
}
