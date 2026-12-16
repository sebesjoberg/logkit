import type { Sink } from "./types.js";

/** Writes records to the browser console with the method that matches the level. */
export function getConsoleSink(): Sink {
    return (record) => {
        const prefix = record.category.length > 0 ? `[${record.category.join(".")}] ` : "";
        const text = `${prefix}${record.message}`;
        // Properties are passed as an object so the developer tools keep them expandable.
        if (Object.keys(record.properties).length > 0) console[record.level](text, record.properties);
        else console[record.level](text);
    };
}
