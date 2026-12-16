import { toJsonSafe } from "./serialize.js";
import { parsePlaceholders } from "./template.js";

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
        let message = "";
        let rendered = 0;
        for (const { name, start, end } of parsePlaceholders(template)) {
            if (!Object.hasOwn(properties, name)) continue;
            message += template.slice(rendered, start) + renderValue(properties[name]);
            rendered = end;
        }
        return message + template.slice(rendered);
    } catch {
        return String(template);
    }
}
