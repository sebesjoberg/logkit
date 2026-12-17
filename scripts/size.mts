// Fails when an entry point, bundled, minified and gzipped, is larger than its budget.
import { appendFile, readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { build, type BuildResult, type OutputFile } from "esbuild";

interface Manifest {
    exports: Record<string, string | { types: string; import: string }>;
}

interface Row {
    subpath: string;
    size: number;
    budget: number;
    ok: boolean;
}

// With `write: false` esbuild returns the bundle in memory, as one file for one entry point.
function bundled(result: BuildResult): OutputFile {
    const [file] = result.outputFiles ?? [];
    if (file === undefined) throw new Error("esbuild returned no output file");
    return file;
}

// Bytes, gzipped. An entry point without a line here gets the default.
const budgets: Record<string, number> = {
    ".": 8500,
    "./otlp": 6000,
    "./faro": 5000,
    "./server": 5000,
    "./lint": 6000,
};
const defaultBudget = 8000;

const manifest = JSON.parse(await readFile("package.json", "utf8")) as Manifest;
const rows: Row[] = [];
for (const [subpath, target] of Object.entries(manifest.exports)) {
    if (typeof target === "string") continue;
    const result = await build({
        entryPoints: [target.import],
        bundle: true,
        minify: true,
        format: "esm",
        platform: "neutral",
        external: ["node:*"],
        write: false,
        logLevel: "silent",
    });
    const size = gzipSync(bundled(result).contents, { level: 9 }).length;
    const budget = budgets[subpath] ?? defaultBudget;
    rows.push({ subpath, size, budget, ok: size <= budget });
}

// An app that imports neither formatter must not bundle them.
const withoutFormatters = await build({
    stdin: { contents: 'export { createLogger, getConsoleSink } from "./dist/index.js";', resolveDir: process.cwd() },
    bundle: true,
    minify: true,
    format: "esm",
    platform: "neutral",
    write: false,
    logLevel: "silent",
});
const leftIn = ["severity_number", "getBuiltinModule"].filter((marker) =>
    bundled(withoutFormatters).text.includes(marker),
);
if (leftIn.length > 0) {
    console.error(`FAIL createLogger and getConsoleSink bundle formatter code (${leftIn.join(", ")}).`);
    process.exitCode = 1;
} else {
    console.log("ok   createLogger and getConsoleSink bundle no formatter");
}

const kb = (bytes: number): string => `${(bytes / 1000).toFixed(2)} kB`;
for (const row of rows) {
    console.log(
        `${row.ok ? "ok  " : "FAIL"} ${row.subpath.padEnd(10)} ${kb(row.size).padStart(9)} of ${kb(row.budget)}`,
    );
}

if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [
        "### Bundle size (minified, gzipped)",
        "",
        "| Entry point | Size | Budget | |",
        "| --- | ---: | ---: | --- |",
        ...rows.map(
            (row) => `| \`${row.subpath}\` | ${kb(row.size)} | ${kb(row.budget)} | ${row.ok ? "ok" : "over"} |`,
        ),
        "",
    ];
    await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join("\n"));
}

if (rows.some((row) => !row.ok)) {
    console.error("An entry point is over its budget. Make it smaller, or raise the budget in scripts/size.mts.");
    process.exitCode = 1;
}
