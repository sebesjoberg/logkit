import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        environment: "happy-dom",
        environmentOptions: { happyDOM: { url: "https://app.example/orders/list?tab=open" } },
        include: ["tests/**/*.test.ts"],
        restoreMocks: true,
    },
});
