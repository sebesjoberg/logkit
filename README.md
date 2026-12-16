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

Working on the package requires Node 24 or later; the published package runs on Node 20 or later. Setup, commands
and conventions are in [CONTRIBUTING.md](CONTRIBUTING.md).

### Releasing

1. In the Actions tab, run **Prepare release** and pick `patch`, `minor` or `major`. It raises the version on a
   branch `release/vX.Y.Z`, opens a pull request `Release vX.Y.Z` with the notes since the previous release, and
   starts the `build` check on it.
2. Review and merge the pull request.
3. The merge changes `package.json` on `main`, which starts the **Release** workflow. It reads the version from
   `package.json`, runs the checks, publishes to npm with trusted publishing, tags the merged commit `vX.Y.Z` and
   creates the GitHub release. A step that is already done is skipped, so a run that finds nothing to do does
   nothing.
4. Release can also be run by hand from the Actions tab. It publishes and tags only from `main`; with `dry_run`
   it runs the checks only.

To prepare a release without the first workflow, run `npm version <patch|minor|major> --no-git-tag-version` on a
branch and open the pull request yourself.

Versions follow semantic versioning. While the version is `0.x`, a breaking change raises the minor and
everything else the patch. From 1.0, a breaking change raises the major, a feature the minor and a fix the patch.

Two settings are needed once:

- In the repository's Actions settings, allow GitHub Actions to create pull requests. Prepare release opens its
  pull request with the workflow token.
- On npmjs.com, add a trusted publisher to the package: GitHub Actions, repository `sebesjoberg/logkit`, workflow
  `release.yml`, no environment.

A trusted publisher can only be added to a package that already exists on npm, so the first version is published
by hand with `npm publish --access public`. The next Release run then only adds the missing tag and release.
Until the first version is on npm, a Release run fails at its publish step.

## License

[MIT](LICENSE)
