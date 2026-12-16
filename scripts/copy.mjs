import { copyFile } from "node:fs/promises";
import { resolve } from "node:path";

const [source, destination] = process.argv.slice(2);
if (source === undefined || destination === undefined) throw new Error("Usage: copy.mjs <source> <destination>");

await copyFile(resolve(process.cwd(), source), resolve(process.cwd(), destination));
