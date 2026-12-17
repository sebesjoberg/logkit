import { rm } from "node:fs/promises";
import { resolve } from "node:path";

for (const target of process.argv.slice(2)) {
    await rm(resolve(process.cwd(), target), { recursive: true, force: true });
}
