# Contributing

Bug reports, ideas and pull requests are welcome. For anything larger than a fix, open an issue first so the
direction can be agreed before you write the code.

## Setup

You need Node 24 and npm.

```sh
git clone https://github.com/sebesjoberg/logkit.git
cd logkit
npm ci
```

The repository has a [dev container](.devcontainer/devcontainer.json) with Node 24 and the oxc and Vitest editor
extensions. Open the folder in VS Code and choose _Reopen in Container_, or create a GitHub Codespace; `npm ci` runs
when the container is created.

| Command                 | What it does                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------ |
| `npm run build`         | Compile to `dist`.                                                                   |
| `npm run lint`          | Build, then run oxlint (with the package's own rules) and the format check.          |
| `npm run lint:fix`      | Build, then apply every automatic lint fix and format.                               |
| `npm run typecheck`     | Build, then type-check the sources, the tests and three consumer fixtures.           |
| `npm test`              | Build, then run the unit tests in a browser-like environment and in Node.            |
| `npm run check:package` | Pack the package, then check the tarball with publint and Are the types wrong.       |
| `npm run size`          | Build, then fail if an entry point, minified and gzipped, is over its budget.        |
| `npm run smoke`         | Build, then run the built package in plain Node against a local HTTP server.         |
| `npm run docs:api`      | Write the API reference as markdown to `docs-api/`. A broken TSDoc comment fails it. |
| `npm run docs:site`     | Write the API reference as a static site to `docs-site/`.                            |
| `npm run check`         | All of the above except `lint:fix` and `docs:site`. Run it before a pull request.    |

`docs-api/` and `docs-site/` are not committed. TypeDoc has its own install in `scripts/docs-api`, because it needs
the TypeScript 6 compiler API; both scripts install it. The **Docs** workflow builds the site on every push to
`main` and deploys it to <https://sebesjoberg.github.io/logkit/>.

oxlint loads the package's own lint rules from `dist/lint.js`, which is why `lint` builds first. All four rules
apply to `src`. `src/sinks/console.ts` is the one file that writes to the console; the rule is off for it in
`.oxlintrc.json`.

The size budgets are in `scripts/size.mts`. Raise one only together with the change that needs it, and say why in the
pull request.

## Where things live

`src/` is in folders by what a thing is, and the files at its top are the entry points:

```text
src/
  index.ts  otlp.ts  faro.ts  server.ts  node.ts  lint.ts   entry points: re-exports only, one per package subpath
  core/        logger, category, types, template, render, redact, serialize, version
  sinks/       console, memory, http (records, spans, both), sampled, otlp, faro
    batching/  the batching sink, the batcher behind it and the fetch transport
  formatters/  layout (the console layout), pretty, json-lines
  tracing/     traceparent, span, traced-fetch, telemetry
  otlp/        mapping: records and spans to the OTLP data model, shared by sinks/otlp, server/ and json-lines
  server/      parse-logs, parse-spans, parse-shared, to-otlp, relay, relay-handler
  node/        context (AsyncLocalStorage), trace-properties, handler (toNodeHandler)
  lint/        the plugin and its rules
```

1. **An entry point only re-exports.** Anything with logic lives in a folder. `src/index.ts` is the table of
   contents of the main entry.
2. **Every built-in sink lives in `sinks/`**, one file per sink or family of sinks. A new one goes there too. A
   formatter, which decides what a record looks like where a sink decides where it goes, lives in `formatters/`.
3. **No file over about 300 lines** without a reason. Split a file that grows past that by job, as `server/` is.
4. **`server/`, `otlp/` and `lint/` stay free of the DOM.** `tsconfig.server.json` type-checks `server.ts` and
   `lint.ts`, and everything they import, without the DOM library. A module in those folders must be imported from
   one of the two, and must not import a module that needs the DOM.
5. **The tests mirror the folders:** `tests/sinks/console.dom.test.ts` tests `src/sinks/console.ts`. A test that
   needs a browser-like environment ends in `.dom.test.ts`, one that needs Node in `.node.test.ts`.

The package's `exports` map lets users import the entry points only, so a module in a folder can move without a
breaking change. Moving or renaming what an entry point exports is one.

## What CI runs

The required check is `build`. It passes when all of these pass:

| Job                          | What it runs                                                                     |
| ---------------------------- | -------------------------------------------------------------------------------- |
| verify (Node 24)             | `lint`, `typecheck`, `test`, `check:package`, `size`, `docs:api` and `npm pack`. |
| test (Node 22)               | `npm test`.                                                                      |
| smoke (Node 22, 24)          | `scripts/smoke.mts` against the packed tarball.                                  |
| smoke (Deno) and smoke (Bun) | The same smoke test in Deno and in Bun.                                          |

The package supports Node 22 and later. Keep `scripts/smoke.mts` free of dependencies so that it runs everywhere: Node,
Deno and Bun run it as TypeScript without a build step. The scripts are TypeScript with erasable syntax only, so that
Node can strip the types, and `npm run typecheck` checks them with `tsconfig.scripts.json`.

Two more workflows run on a pull request and are not required:

- **Preview** publishes the pull request's build to [pkg.pr.new](https://pkg.pr.new) and comments the install
  command, so a change can be tried in another project before it is released.
- **CodeQL** scans the code.

No workflow here runs [logkit-demo](https://github.com/sebesjoberg/logkit-demo): the demo follows logkit's
releases, not the other way round. To try a change in it before a release, see below.

## Trying a change in the demo

[logkit-demo](https://github.com/sebesjoberg/logkit-demo) is a page and a relay with end-to-end tests. Install
your build into it without changing its `package.json`:

```sh
npm pack
cd ../logkit-demo
npm install
npm install --no-save --no-package-lock ../logkit/sebesjoberg-logkit-<version>.tgz
npm run test:e2e
```

## Documentation

The [wiki](https://github.com/sebesjoberg/logkit/wiki) is published from the `wiki/` folder when a change to it
reaches `main`. Change the pages there, in the same pull request as the code they describe. An edit made in the
wiki itself is overwritten by the next publish. Links between pages use the wiki form, `[[Page Name]]`.

## What reviewers hold to

- Strict TypeScript: no `any`, no type assertions to get past the compiler, no non-null `!`.
- No runtime dependencies and no peer dependencies. This is a hard rule.
- The main entry runs in a browser and on a server. Feature-detect at call time, and import nothing from `node:`
  there.
- Tests are named after the behaviour they check, and a change in behaviour comes with one.
- Log templates are constant strings with `{Name}` placeholders. The lint rules check this.
- Comments say why, when the code cannot.

## Pull requests

Open the pull request against `main`. It is merged when the `build` check passes and one review approves it. Say
what changed and how you tested it.

## Changelog

There is no `CHANGELOG` file. The [GitHub releases](https://github.com/sebesjoberg/logkit/releases) are the
changelog, and their notes are generated from the titles of the merged pull requests. Write the title as the
changelog entry: what changed for someone who uses the package, in one line. The labels `breaking`, `enhancement`,
`bug`, `documentation` and `dependencies` decide the section the entry is listed under.

Releases are described in the [README](README.md#releasing).

By contributing you agree that your contribution is licensed under the [MIT license](LICENSE).
