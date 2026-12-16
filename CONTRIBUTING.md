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

| Command             | What it does                                                     |
| ------------------- | ---------------------------------------------------------------- |
| `npm run lint`      | oxlint, including the package's own rules, and the format check. |
| `npm run typecheck` | The sources, the tests and two consumer fixtures.                |
| `npm test`          | The unit tests, in a browser-like environment and in Node.       |
| `npm run build`     | Compile to `dist`.                                               |

`npm run lint:fix` applies every automatic fix and formats.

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

## What reviewers hold to

- Strict TypeScript: no `any`, no type assertions to get past the compiler, no non-null `!`.
- No runtime dependencies and no peer dependencies. This is a hard rule.
- The main entry runs in a browser and on a server. Feature-detect at call time, and import nothing from `node:`
  there.
- Tests are named after the behaviour they check, and a change in behaviour comes with one.
- Log templates are constant strings with `{Name}` placeholders. The lint rules check this.
- Comments say why, when the code cannot.

## Pull requests

Open the pull request against `main`. The `build` check must pass. Say what changed and how you tested it.

Releases are described in the [README](README.md#releasing).

By contributing you agree that your contribution is licensed under the [MIT license](LICENSE).
