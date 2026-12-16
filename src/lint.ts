import type { ESLint, Linter, Rule } from "eslint";
import { constantTemplate } from "./lint/constant-template.js";
import { placeholderCasing } from "./lint/placeholder-casing.js";
import { placeholdersHaveProperties } from "./lint/placeholders-have-properties.js";

export type { PlaceholderCasing, SharedOptions } from "./lint/shared.js";

export const meta = { name: "web-logkit", version: "0.1.0" };

export const rules: Record<string, Rule.RuleModule> = {
    "constant-template": constantTemplate,
    "placeholders-have-properties": placeholdersHaveProperties,
    "placeholder-casing": placeholderCasing,
};

const recommended: Linter.Config = {
    name: "web-logkit/recommended",
    rules: {
        "web-logkit/constant-template": "error",
        "web-logkit/placeholders-have-properties": "error",
        "web-logkit/placeholder-casing": "error",
    },
};

export const configs = { recommended };

export const plugin: ESLint.Plugin = { meta, rules, configs };

recommended.plugins = { "web-logkit": plugin };

// ESLint and oxlint both load a plugin from the module's default export.
export default plugin;
