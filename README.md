# logkit [![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) [![npm version](https://img.shields.io/npm/v/@sebesjoberg/logkit.svg?style=flat)](https://www.npmjs.com/package/@sebesjoberg/logkit) [![Weekly downloads](https://img.shields.io/npm/dw/@sebesjoberg/logkit.svg)](https://www.npmjs.com/package/@sebesjoberg/logkit) [![Build and Test](https://github.com/sebesjoberg/logkit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/sebesjoberg/logkit/actions/workflows/ci.yml) [![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

Structured logging for TypeScript in the browser and on the server, with no dependencies.

## Install

```sh
npm install @sebesjoberg/logkit
```

## Usage

Create the logger once, in one file of your app:

```ts
// log.ts
import { createLogger, getConsoleSink, getHttpSink } from "@sebesjoberg/logkit";

export const logger = createLogger({
  category: "app",
  sinks: [
    { sink: getConsoleSink(), minLevel: "debug" },
    { sink: getHttpSink({ url: "/api/logs" }), minLevel: "warn" },
  ],
});
```

Use it everywhere else:

```ts
import { logger } from "./log";

const log = logger.child("orders");

log.info("Loaded {Count} orders", { Count: 25 });
log.warn("Order {OrderId} is {MinutesLate} minutes late", { OrderId: 1042, MinutesLate: 17 });

try {
  await saveOrder(order);
} catch (error) {
  log.error("Could not save order {OrderId}", error, { OrderId: order.id });
}
```

## Features

- No dependencies and no peer dependencies.
- One entry point for the browser and for Node, Deno, Bun and workers.
- Message templates with `{Name}` placeholders, levels, categories and child loggers, with methods named as on
  `console`.
- Built-in sinks: console, batched JSON to your own backend, OTLP/HTTP to a collector, and memory for tests.
- Your own sink is a function; `createBatchingSink` adds batching, a capped queue, retries and sending on page
  leave.
- W3C trace context (`traceparent`) on `fetch`, with a warning logged when a request fails.
- Helpers for the backend endpoint that validates the batches and forwards them as OTLP.
- Lint rules for message templates, for ESLint and oxlint.

## Documentation

- [Getting started](https://github.com/sebesjoberg/logkit/wiki/Getting-Started)
- [Sinks](https://github.com/sebesjoberg/logkit/wiki/Sinks)
- [Writing a sink](https://github.com/sebesjoberg/logkit/wiki/Writing-a-Sink)
- [Tracing](https://github.com/sebesjoberg/logkit/wiki/Tracing)
- [Backend endpoint](https://github.com/sebesjoberg/logkit/wiki/Backend-Endpoint)
- [Browser and server](https://github.com/sebesjoberg/logkit/wiki/Browser-and-Server)
- [Lint rules](https://github.com/sebesjoberg/logkit/wiki/Lint-Rules)

A runnable demo with a relay and end-to-end tests is in [logkit-demo](https://github.com/sebesjoberg/logkit-demo).

## Development

Requires Node 24 or later to work on the package; the published package runs on Node 20 or later. The code is
compiled and type-checked with TypeScript 7.

| Command             | What it does                                                                |
| ------------------- | --------------------------------------------------------------------------- |
| `npm run build`     | Compile to `dist`.                                                          |
| `npm test`          | Build, then run the unit tests in a browser-like and a Node environment.    |
| `npm run typecheck` | Build, then type-check the sources, the tests and two consumer setups.      |
| `npm run lint`      | Build, then run oxlint (with the package's own rules) and the format check. |
| `npm run lint:fix`  | Apply lint fixes and format.                                                |

### Releasing

1. In the Actions tab, run **Prepare release** and pick `patch`, `minor` or `major`. It raises the version and
   opens a pull request `Release vX.Y.Z` with the notes since the previous release.
2. Review and merge the pull request.
3. The **Release** workflow then publishes to npm with trusted publishing, tags `vX.Y.Z` and creates the GitHub
   release. It can also be run by hand from the Actions tab, and a run that finds nothing to do does nothing.
4. To prepare a release by hand instead, run `npm version <patch|minor|major> --no-git-tag-version` on a branch
   and open the pull request yourself.

Versions follow semantic versioning. While the version is `0.x`, a breaking change raises the minor and
everything else the patch. From 1.0, a breaking change raises the major, a feature the minor and a fix the patch.

The first version is published by hand with `npm publish --access public`: a trusted publisher can only be set up
for a package that already exists on npm. The next Release run then only adds the missing tag and release.

## License

[MIT](LICENSE)
