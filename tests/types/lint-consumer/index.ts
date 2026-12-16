import logkit, { configs, meta, plugin, rules } from "@sebesjoberg/logkit/lint";
import type { LintConfig, LintRule, PlaceholderCasing, SharedOptions } from "@sebesjoberg/logkit/lint";

const casing: PlaceholderCasing = "camelCase";
const options: SharedOptions = { loggerNames: ["log", "audit"], placeholderCasing: casing };

export const config: LintConfig = {
    ...configs.recommended,
    rules: { ...configs.recommended.rules, "logkit/no-console": "warn" },
};
export const settings = { logkit: options };
export const noConsole: LintRule | undefined = rules["no-console"];
export const name: string = `${meta.name} ${plugin.meta.version}`;
export const same: boolean = logkit === plugin && plugin.configs.recommended === configs.recommended;
