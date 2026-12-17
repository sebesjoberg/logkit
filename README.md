# logkit [![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) [![npm version](https://img.shields.io/npm/v/@sebesjoberg/logkit.svg?style=flat)](https://www.npmjs.com/package/@sebesjoberg/logkit) [![Weekly downloads](https://img.shields.io/npm/dw/@sebesjoberg/logkit.svg)](https://www.npmjs.com/package/@sebesjoberg/logkit) [![Build and Test](https://github.com/sebesjoberg/logkit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/sebesjoberg/logkit/actions/workflows/ci.yml) [![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

Structured logging and lightweight tracing for TypeScript in the browser and on the server, with no dependencies.

## Install

```sh
npm install @sebesjoberg/logkit
```

The package is ES modules only: use `import`, not `require`.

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

To trace as well, create the logger with `createTelemetry`. It gives you the logger, a `fetch` that sets the W3C
`traceparent` header, and spans, all writing to the same sinks:

```ts
// log.ts
import { createTelemetry, getConsoleSink, getHttpSinks } from "@sebesjoberg/logkit";

const sinks = getHttpSinks({ url: "/api/logkit" });

export const telemetry = createTelemetry({
  category: "app",
  sinks: [getConsoleSink(), sinks.logs],
  spans: sinks.spans,
});
export const { logger, fetch: tracedFetch } = telemetry;
```

```ts
// checkout.ts
import { telemetry } from "./log";

export function checkOut(cartId: number): Promise<Response> {
  return telemetry.withSpan("check out", (span) =>
    telemetry.fetch(`/api/carts/${cartId}/order`, { method: "POST", headers: { traceparent: span.traceparent } }),
  );
}
```

The browser posts records and spans to `/api/logkit`; `createRelayHandler` from `@sebesjoberg/logkit/server` is a
ready-made route for it.

![Grafana Explore listing warn and error records from a browser, with one record opened to show its template, properties, trace id and span id as fields](https://raw.githubusercontent.com/sebesjoberg/logkit-demo/main/docs/grafana-logs.png)

Records from the [demo](https://github.com/sebesjoberg/logkit-demo) page in Grafana, sent through its relay as
OTLP: the properties, the template and the trace id of each record are fields to filter on.

## Features

- No dependencies and no peer dependencies.
- One main entry point for the browser and for Node, Deno, Bun and workers, and a `./node` entry point for
  properties that follow an asynchronous call chain.
- Message templates with `{Name}` placeholders, levels, categories and child loggers, with methods named as on
  `console`.
- Built-in sinks: console, batched JSON to your own backend, OTLP/HTTP to a collector, Faro's format to a
  collector's Faro receiver, and memory for tests.
- `sampled(sink, { rate })` passes on a share of the `debug` and `info` records of a busy category; `warn` and
  `error` always pass.
- Console lines with the time, level and category, coloured by level in a terminal and in developer tools.
- Formatters for sinks that write text: `jsonLines()` writes one JSON object per line with the field names of
  the OTLP mapping, for a log scraper, and `pretty()` the console layout as text, for a terminal.
- Your own sink is a function; `createBatchingSink` adds batching, a capped queue, retries and sending on page
  leave.
- `createTelemetry`: the logger, a traced `fetch` and spans in one object, with one `flush()` and `dispose()`.
- W3C trace context (`traceparent`) on `fetch`, with a warning logged when a request fails.
- Client spans for those requests, and spans of your own with `startSpan` and `withSpan`, sent like the records,
  so the server's span has a parent in the trace backend. Tracing is kept small on purpose; see
  [Tracing](https://github.com/sebesjoberg/logkit/wiki/Tracing).
- A ready-made backend endpoint, `createRelayHandler`, that validates the batches, stamps who the user is and
  forwards them as OTLP, and the functions it is made of.
- One `log.ts` for server and client code in Next.js and TanStack Start, with `getAppSinks`: logs pushed as
  OTLP, or written to stdout as JSON lines for Alloy or Promtail, the browser's included, with spans pushed
  either way.
- Lint rules for message templates, for ESLint and oxlint.
- A `no-console` lint rule that moves `console` calls to the logger, with a fix where that is safe.

## Documentation

- [Getting started](https://github.com/sebesjoberg/logkit/wiki/Getting-Started)
- [Sinks](https://github.com/sebesjoberg/logkit/wiki/Sinks)
- [Writing a sink](https://github.com/sebesjoberg/logkit/wiki/Writing-a-Sink)
- [Context and redaction](https://github.com/sebesjoberg/logkit/wiki/Context-and-Redaction)
- [Tracing](https://github.com/sebesjoberg/logkit/wiki/Tracing)
- [Server and client apps](https://github.com/sebesjoberg/logkit/wiki/Server-and-Client-Apps)
- [Push or scrape](https://github.com/sebesjoberg/logkit/wiki/Push-or-Scrape)
- [Backend endpoint](https://github.com/sebesjoberg/logkit/wiki/Backend-Endpoint)
- [Browser and server](https://github.com/sebesjoberg/logkit/wiki/Browser-and-Server)
- [Lint rules](https://github.com/sebesjoberg/logkit/wiki/Lint-Rules)
- Recipes for the backend endpoint: [Express](https://github.com/sebesjoberg/logkit/wiki/Recipe-Express),
  [Fastify](https://github.com/sebesjoberg/logkit/wiki/Recipe-Fastify),
  [Hono](https://github.com/sebesjoberg/logkit/wiki/Recipe-Hono),
  [Next.js](https://github.com/sebesjoberg/logkit/wiki/Recipe-Next.js),
  [TanStack Start](https://github.com/sebesjoberg/logkit/wiki/Recipe-TanStack-Start) and
  [ASP.NET Core](https://github.com/sebesjoberg/logkit/wiki/Recipe-ASP.NET-Core)
- [Recipe for a collector's Faro receiver](https://github.com/sebesjoberg/logkit/wiki/Recipe-Faro-Receiver), with
  no backend endpoint
- [API reference](https://sebesjoberg.github.io/logkit/) for the six entry points
- [Path to 1.0](https://github.com/sebesjoberg/logkit/wiki/Stability)

Try it: [logkit-demo](https://github.com/sebesjoberg/logkit-demo) is a runnable page with a relay and end-to-end
tests.

## Development

Working on the package requires Node 24 or later; the published package runs on Node 20 or later. Setup, commands
and conventions are in [CONTRIBUTING.md](CONTRIBUTING.md).

### Releasing

Releases are automated in CI. Run the [Prepare release](https://github.com/sebesjoberg/logkit/actions/workflows/prepare-release.yml) action, pick `patch`, `minor` or `major`, and on the pull request it opens click **Approve workflows to run**, then merge it. CI then stages the version on npm, tags the commit and creates the GitHub release. A maintainer approves the staged version on npmjs.com; until then it cannot be installed.

Versions follow [Semantic Versioning](https://semver.org/). The details are on the [Releasing](https://github.com/sebesjoberg/logkit/wiki/Releasing) wiki page.

## License

[MIT](LICENSE)
