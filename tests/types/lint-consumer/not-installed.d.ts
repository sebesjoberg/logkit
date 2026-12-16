// The tsconfig maps eslint, @eslint/* and estree here, as if they were not installed: a project that runs the plugin
// only through oxlint may have none of them. This module has none of their exports, so a declaration of the lint
// entry that imports from them fails to compile. Every declaration of the entry is compiled.
export type NotInstalled = never;
