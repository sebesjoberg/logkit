import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The rules of "Where things live" in CONTRIBUTING.md that a test can hold.
const src = fileURLToPath(new URL("../src", import.meta.url));
const entryPoints = ["faro.ts", "index.ts", "lint.ts", "node.ts", "otlp.ts", "server.ts"];

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function withoutComments(text: string): string {
    return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function sourceFiles(folder: string): string[] {
    return readdirSync(folder, { recursive: true, encoding: "utf8" })
        .filter((name) => name.endsWith(".ts") && !name.endsWith(".d.ts"))
        .map((name) => join(folder, name));
}

// The modules a file imports, followed to the end, as absolute paths of .ts files.
function reachableFrom(files: string[]): Set<string> {
    const seen = new Set<string>();
    const pending = [...files];
    for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
        if (seen.has(file)) continue;
        seen.add(file);
        for (const [, specifier = ""] of readFileSync(file, "utf8").matchAll(/from\s+"(\.{1,2}\/[^"]+)"/g)) {
            pending.push(resolve(dirname(file), specifier.replace(/\.js$/, ".ts")));
        }
    }
    return seen;
}

describe("source layout", () => {
    it("keeps only the entry points at the top of src, one per package subpath", () => {
        const manifest: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
        const exportsMap: unknown = isRecord(manifest) ? manifest.exports : undefined;
        const subpathEntries = Object.values(isRecord(exportsMap) ? exportsMap : {})
            .map((target) => (isRecord(target) && typeof target.import === "string" ? target.import : ""))
            .filter((target) => target.startsWith("./dist/"))
            .map((target) => target.replace("./dist/", "").replace(/\.js$/, ".ts"));
        const topLevel = readdirSync(src, { withFileTypes: true })
            .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
            .map((entry) => entry.name);

        expect(new Set(topLevel)).toEqual(new Set(entryPoints));
        expect(subpathEntries).toHaveLength(entryPoints.length);
        expect(new Set(subpathEntries)).toEqual(new Set(entryPoints));
    });

    it.each(entryPoints)("lets the entry point %s only re-export", (name) => {
        const statements = withoutComments(readFileSync(join(src, name), "utf8"))
            .split(";")
            .map((statement) => statement.trim())
            .filter((statement) => statement !== "");

        expect(statements.length).toBeGreaterThan(0);
        for (const statement of statements) expect(statement).toMatch(/^export (type )?\{[^}]*\} from "\.\/[^"]+"$/);
    });

    it("type-checks everything under server/, otlp/ and lint/ without the DOM, through the server and lint entries", () => {
        // tsconfig.server.json lists only the two entry points, so a module they do not import would escape it.
        const checked = reachableFrom([join(src, "server.ts"), join(src, "lint.ts")]);
        const domFree = ["server", "otlp", "lint"].flatMap((folder) => sourceFiles(join(src, folder)));
        const unchecked = domFree.filter((file) => !checked.has(file)).map((file) => relative(src, file));

        expect(domFree.length).toBeGreaterThan(0);
        expect(unchecked).toEqual([]);
    });
});
