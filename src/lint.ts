export { configs, meta, plugin, rules } from "./lint/plugin.js";
// ESLint and oxlint both load a plugin from the module's default export.
export { plugin as default } from "./lint/plugin.js";
export type { PlaceholderCasing, SharedOptions } from "./lint/shared.js";
export type { LintConfig, LintPlugin, LintRule } from "./lint/types.js";
