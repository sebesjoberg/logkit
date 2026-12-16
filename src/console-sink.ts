import type { Sink } from "./types.js";

/**
 * Writes records to the console with the method that matches the level. Outside a browser each line starts
 * with the time and the level, which a terminal does not show the way developer tools do.
 */
export function getConsoleSink(): Sink {
    return (record) => {
        const category = record.category.length > 0 ? `[${record.category.join(".")}] ` : "";
        const stamp =
            typeof document === "undefined"
                ? `${new Date(record.timestamp).toISOString()} ${record.level.toUpperCase().padEnd(5)} `
                : "";
        const text = `${stamp}${category}${record.message}`;
        // Properties are passed as an object so developer tools keep them expandable and Node inspects them.
        if (Object.keys(record.properties).length > 0) console[record.level](text, record.properties);
        else console[record.level](text);
    };
}
