// Fails when an entry point, bundled, minified and gzipped, is larger than its budget.
import { appendFile, readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

// Bytes, gzipped. An entry point without a line here gets the default.
const budgets = {
    ".": 8000,
    "./otlp": 6000,
    "./faro": 5000,
    "./server": 5000,
    "./lint": 6000,
};
const defaultBudget = 8000;

const manifest = JSON.parse(await readFile("package.json", "utf8"));
const rows = [];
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
    const size = gzipSync(result.outputFiles[0].contents, { level: 9 }).length;
    const budget = budgets[subpath] ?? defaultBudget;
    rows.push({ subpath, size, budget, ok: size <= budget });
}

const kb = (bytes) => `${(bytes / 1000).toFixed(2)} kB`;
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
    console.error("An entry point is over its budget. Make it smaller, or raise the budget in scripts/size.mjs.");
    process.exitCode = 1;
}
