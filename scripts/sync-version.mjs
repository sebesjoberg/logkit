import { readFile, writeFile } from "node:fs/promises";

// Run by `npm version`: the lint plugin reports the package version, and the compiler cannot read package.json.
const { version } = JSON.parse(await readFile("package.json", "utf8"));
await writeFile("src/core/version.ts", `export const version = ${JSON.stringify(version)};\n`);
