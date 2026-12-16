import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        restoreMocks: true,
        projects: [
            {
                extends: true,
                test: {
                    name: "browser",
                    environment: "happy-dom",
                    environmentOptions: { happyDOM: { url: "https://app.example/orders/list?tab=open" } },
                    include: ["tests/**/*.test.ts"],
                    exclude: ["tests/**/*.node.test.ts"],
                },
            },
            {
                extends: true,
                test: {
                    name: "node",
                    environment: "node",
                    include: ["tests/**/*.test.ts"],
                    exclude: ["tests/**/*.dom.test.ts"],
                },
            },
        ],
    },
});
