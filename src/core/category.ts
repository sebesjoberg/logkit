import type { LogLevel } from "./types.js";

/** A category as one segment or a list of segments. */
export type Category = string | readonly string[];

/** A class or function whose `name` is used as a category segment. */
export type CategorySource = (abstract new (...args: never[]) => unknown) | ((...args: never[]) => unknown);

const anonymousCategory = "anonymous";

function nameOf(source: CategorySource): string {
    try {
        const name: unknown = source.name;
        return typeof name === "string" && name !== "" ? name : anonymousCategory;
    } catch {
        return anonymousCategory;
    }
}

export function toSegments(category: Category | CategorySource | undefined): readonly string[] {
    if (category === undefined) return [];
    if (typeof category === "function") return [nameOf(category)];
    return typeof category === "string" ? [category] : category;
}

export function startsWith(category: readonly string[], prefix: readonly string[]): boolean {
    return prefix.length <= category.length && prefix.every((segment, index) => segment === category[index]);
}

/** The level `levels` sets for a category: the one under the longest prefix that matches it, written with dots. */
export function levelFor(
    category: readonly string[],
    levels: Record<string, LogLevel> | undefined,
): LogLevel | undefined {
    if (levels === undefined) return undefined;
    const name = category.join(".");
    let best: string | undefined;
    for (const prefix of Object.keys(levels)) {
        const matches = name === prefix || name.startsWith(`${prefix}.`);
        if (matches && (best === undefined || prefix.length > best.length)) best = prefix;
    }
    return best === undefined ? undefined : levels[best];
}
