import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const playground = resolve(root, "playground");

const commands = [
    ["relay", [resolve(playground, "relay/server.ts")]],
    ["vite", [resolve(root, "node_modules/vite/bin/vite.js")]],
];

const children = commands.map(([name, args]) => {
    const child = spawn(process.execPath, args, { cwd: playground, stdio: "inherit" });
    child.on("exit", (code) => {
        console.log(`${name} exited with code ${code}`);
        stop(code ?? 0);
    });
    return child;
});

function stop(exitCode) {
    for (const child of children) child.kill();
    process.exitCode = exitCode;
}

process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
