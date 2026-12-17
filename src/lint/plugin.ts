import { constantTemplate } from "./constant-template.js";
import { noConsole } from "./no-console.js";
import { placeholderCasing } from "./placeholder-casing.js";
import { placeholdersHaveProperties } from "./placeholders-have-properties.js";
import type { LintConfig, LintPlugin, LintRule } from "./types.js";
import { version } from "../core/version.js";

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
