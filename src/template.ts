export interface Placeholder {
    /** The name between the braces, without surrounding spaces. */
    name: string;
    /** Index of the opening brace in the template. */
    start: number;
    /** Index just past the closing brace. */
    end: number;
}

const placeholderPattern = /\{([^{}]+)\}/g;

/** Finds the `{Name}` placeholders of a message template, in order. The renderer and the lint rules both use it. */
export function parsePlaceholders(template: string): Placeholder[] {
    const placeholders: Placeholder[] = [];
    for (const match of template.matchAll(placeholderPattern)) {
        const name = match[1]?.trim() ?? "";
        placeholders.push({ name, start: match.index, end: match.index + match[0].length });
    }
    return placeholders;
}
