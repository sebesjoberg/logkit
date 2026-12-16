# Browser and server

The same entry point runs in a browser and on a server runtime: Node 20 or later, Deno, Bun and workers. Nothing
browser-specific is touched unless it exists, and no polyfill is needed.

| Behaviour                       | Browser                                  | Server                                                  |
| ------------------------------- | ---------------------------------------- | ------------------------------------------------------- |
| Logger and memory sink          | yes                                      | yes                                                     |
| Console sink                    | level, `[category]`, message, properties | the same, after the time                                |
| HTTP, OTLP and batching sinks   | yes                                      | yes, with the global `fetch`                            |
| Sending the queue on page leave | `sendBeacon` or a keepalive `fetch`      | none: `await logger.dispose()` before the process exits |
| Flush interval and retry timers | normal timers                            | unreferenced where timers have `unref`, as in Node      |
| `telemetry.fetch` by default    | `traceparent` on same-origin requests    | on no request, until `propagateTo` says which           |
| `@sebesjoberg/logkit/server`    | not meant for it                         | yes                                                     |
| `@sebesjoberg/logkit/node`      | no: it imports `node:async_hooks`        | Node, and runtimes that provide that module             |
| Unhandled errors                | not registered; see [[Getting Started]]  | not registered; see [[Getting Started]]                 |

## Process exit

An unreferenced timer does not keep the process alive, so neither a queue waiting for its flush interval nor a
batch waiting to be retried against an unreachable backend stops Node from exiting. What is still queued at
that point is lost. To deliver it, `await logger.dispose()` (or `await logger.flush()`) before the process
exits: while that promise is pending, the retry wait does keep the process alive, until the batch is delivered
or its attempts are used up. With `createTelemetry`, `await telemetry.dispose()` does the same for the span sink.

## A relative URL on a server

A sink with a URL such as `/api/logs` works in a page, which resolves it against its own address. On a server
there is nothing to resolve it against. This happens when a module written for the browser is also evaluated on
the server, as a client component is while it is rendered there.

The sink then sends nothing and retries nothing. Its first record throws an error that says so, which the logger
reports like any sink failure: to `onSinkError`, or once to the console. Every record written to that sink on the
server is discarded at once, and `flush()` returns immediately. A span sink behaves the same: the first failure
of the span sink given to `createTelemetry` is reported once, as a warning to the telemetry's logger.

To log from both sides, use `getAppSinks`, which picks the destination by where it runs; see
[[Server and Client Apps]]. Otherwise give the sink an absolute URL on the server, or leave it out there. A sink
with an absolute URL, or with a `fetch` of your own, is not affected.

"Browser" means a page. A web worker has no `document`, so the console sink and the page-leave row behave as on
a server there.

## On a server

```ts
import { createLogger, getConsoleSink, getHttpSink } from "@sebesjoberg/logkit";

export const logger = createLogger({
  category: "worker",
  sinks: [getConsoleSink(), { sink: getHttpSink({ url: "https://logs.example/api/logs" }), minLevel: "warn" }],
});

logger.info("Started with {Workers} workers", { Workers: 4 });

await logger.dispose();
```

The types need either the DOM library or `@types/node` in your project, for `fetch`.

## The Node entry

`@sebesjoberg/logkit/node` holds what needs a Node module: `createLogContext()`, which carries properties such
as a trace id through an asynchronous call chain with `AsyncLocalStorage`, and `traceProperties(traceparent)`,
which reads them from an incoming header. It is the only entry point that imports from `node:`, so the main
entry stays usable in a browser bundle. See [[Context and Redaction]].
