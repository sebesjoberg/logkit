// The part of Node's module that src/node/ uses. The package is built without @types/node, so that no other
// source file can come to depend on a Node global; tsconfig.json checks src/node/ against the real declarations.
declare module "node:async_hooks" {
    export class AsyncLocalStorage<T> {
        run<R>(store: T, callback: () => R): R;
        getStore(): T | undefined;
    }
}
