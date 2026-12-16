import { toJsonSafe } from "./serialize.js";

const placeholderPattern = /\{([^{}]+)\}/g;

/** Renders a value for a log message. Never throws. */
export function renderValue(value: unknown): string {
    try {
        if (typeof value === "string") return value;
        if (value instanceof Error) return `${value.name}: ${value.message}`;
        const safe = toJsonSafe(value);
        return typeof safe === "string" ? safe : JSON.stringify(safe);
    } catch {
        return "[Unserializable]";
    }
}

/** Replaces each `{Name}` that has a property of that name; other placeholders stay as written. Never throws. */
export function renderTemplate(template: string, properties: Record<string, unknown>): string {
    try {
        return template.replace(placeholderPattern, (placeholder, name: string) => {
            const key = name.trim();
            return Object.hasOwn(properties, key) ? renderValue(properties[key]) : placeholder;
        });
    } catch {
        return String(template);
    }
}
