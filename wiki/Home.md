# logkit

logkit is a structured logger with lightweight tracing for TypeScript that runs in the browser and on the server and
has no dependencies.
You log a constant message template with named values, and sinks decide where each record goes: the console,
your own backend, an OTLP collector, or a function you write. With `createTelemetry` it also adds W3C trace
context and spans to `fetch` and spans to your own work, helps the backend endpoint that receives browser logs,
and ships lint rules for message templates.

## Guide

- [[Getting Started]]: install, the `log.ts` file, levels, templates, child loggers.
- [[Sinks]]: the built-in sinks and their options.
- [[Writing a Sink]]: a function sink, the lifecycle, a batched sink for your own backend.
- [[Context and Redaction]]: properties for every record with `context` and `with()`, and hiding values with
  `redact`.
- [[Tracing]]: `traceparent` on `fetch`, client spans, and logging failed requests.
- [[Server and Client Apps]]: one `log.ts` for server and client code in Next.js and TanStack Start, and the
  choice between sending to a collector directly and through your backend.

## Recipes

Complete endpoints that receive the browser's log records and spans, and a collector that receives them
with no endpoint.

- [[Next.js|Recipe Next.js]]: one `log.ts` and an App Router route handler.
- [[TanStack Start|Recipe TanStack Start]]: one `log.ts` and a server route.
- [[Hono|Recipe Hono]]: the relay handler, on Node and other runtimes.
- [[Express|Recipe Express]]: the relay handler behind `toNodeHandler`.
- [[Fastify|Recipe Fastify]]: the relay handler behind `toNodeHandler`, in a plugin of its own.
- [[ASP.NET Core|Recipe ASP.NET Core]]: a minimal API in C# that logs through `ILogger` and passes spans on,
  or passes both on to the collector.
- [[Faro Receiver|Recipe Faro Receiver]]: records and spans in one request straight to a collector's Faro
  receiver, with no route on your server.

## Reference

- [API reference](https://sebesjoberg.github.io/logkit/): every export of the six entry points, generated from the
  source.
- [[Backend Endpoint]]: the wire format, the relay handler and how to receive a batch safely.
- [[Browser and Server]]: what differs between runtimes.
- [[Lint Rules]]: rules for message templates and for `console` calls, for ESLint and oxlint.

## Maintainers

- [[Releasing]]: how a new version is cut.
- [[Stability]]: what is settled, what may change, and the path to 1.0.
