# logkit

logkit is a structured logger for TypeScript that runs in the browser and on the server and has no dependencies.
You log a constant message template with named values, and sinks decide where each record goes: the console,
your own backend, an OTLP collector, or a function you write. It also adds W3C trace context to `fetch`, helps
the backend endpoint that receives browser logs, and ships lint rules for message templates.

## Guide

- [[Getting Started]]: install, the `log.ts` file, levels, templates, child loggers.
- [[Sinks]]: the built-in sinks and their options.
- [[Writing a Sink]]: a function sink, the lifecycle, a batched sink for your own backend.
- [[Context and Redaction]]: properties for every record with `context` and `with()`, and hiding values with
  `redact`.
- [[Tracing]]: `traceparent` on `fetch`, client spans, and logging failed requests.

## Recipes

Complete endpoints that receive the browser's batches at `POST /api/logs`.

- [[Express|Recipe Express]]: TypeScript with `parseLogBatch`.
- [[Hono|Recipe Hono]]: TypeScript with `parseLogBatch`, on Node and other runtimes.
- [[Fastify|Recipe Fastify]]: TypeScript with `parseLogBatch` and a route `bodyLimit`.
- [[Next.js|Recipe Next.js]]: an App Router route handler that caps the body while reading it.
- [[ASP.NET Core|Recipe ASP.NET Core]]: a minimal API in C# that logs through `ILogger`.

## Reference

- [API reference](https://sebesjoberg.github.io/logkit/): every export of the five entry points, generated from the
  source.
- [[Backend Endpoint]]: the wire format and how to receive it safely.
- [[Browser and Server]]: what differs between runtimes.
- [[Lint Rules]]: rules for message templates and for `console` calls, for ESLint and oxlint.

## Maintainers

- [[Releasing]]: how a new version is cut.
- [[Stability]]: what is settled, what may change, and the path to 1.0.
