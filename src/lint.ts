import type { ESLint, Linter, Rule } from "eslint";
import { constantTemplate } from "./lint/constant-template.js";
import { noConsole } from "./lint/no-console.js";
import { placeholderCasing } from "./lint/placeholder-casing.js";
import { placeholdersHaveProperties } from "./lint/placeholders-have-properties.js";
import { version } from "./version.js";

export type { PlaceholderCasing, SharedOptions } from "./lint/shared.js";

export const meta = { name: "logkit", version };

export const rules: Record<string, Rule.RuleModule> = {
    "constant-template": constantTemplate,
    "placeholders-have-properties": placeholdersHaveProperties,
    "placeholder-casing": placeholderCasing,
    "no-console": noConsole,
};

const recommended: Linter.Config = {
    name: "logkit/recommended",
    rules: {
        "logkit/constant-template": "error",
        "logkit/placeholders-have-properties": "error",
        "logkit/placeholder-casing": "error",
        "logkit/no-console": "error",
    },
};

export const configs = { recommended };

export const plugin: ESLint.Plugin & { configs: typeof configs } = { meta, rules, configs };

recommended.plugins = { logkit: plugin };

// ESLint and oxlint both load a plugin from the module's default export.
export default plugin;
