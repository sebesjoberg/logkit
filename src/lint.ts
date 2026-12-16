import { constantTemplate } from "./lint/constant-template.js";
import { noConsole } from "./lint/no-console.js";
import { placeholderCasing } from "./lint/placeholder-casing.js";
import { placeholdersHaveProperties } from "./lint/placeholders-have-properties.js";
import type { LintConfig, LintPlugin, LintRule } from "./lint/types.js";
import { version } from "./version.js";

export type { PlaceholderCasing, SharedOptions } from "./lint/shared.js";
export type { LintConfig, LintPlugin, LintRule } from "./lint/types.js";

export const meta = { name: "logkit", version };

export const rules: Record<string, LintRule> = {
    "constant-template": constantTemplate,
    "placeholders-have-properties": placeholdersHaveProperties,
    "placeholder-casing": placeholderCasing,
    "no-console": noConsole,
};

const recommended: LintConfig = {
    name: "logkit/recommended",
    rules: {
        "logkit/constant-template": "error",
        "logkit/placeholders-have-properties": "error",
        "logkit/placeholder-casing": "error",
        "logkit/no-console": "error",
    },
};

export const configs = { recommended };

export const plugin: LintPlugin = { meta, rules, configs };

recommended.plugins = { logkit: plugin };

// ESLint and oxlint both load a plugin from the module's default export.
export default plugin;
