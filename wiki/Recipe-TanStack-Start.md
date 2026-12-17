# Recipe: TanStack Start

A [TanStack Start](https://tanstack.com/start) application that logs from server and client code with one
`log.ts`, and a server route that relays the browser's records and spans to an OpenTelemetry collector. It was
run on `@tanstack/react-start` 1.170.1 with Vite 8.4.4, `vite build` and `vite preview`. For a server whose stdout
is scraped, [Logs to stdout](#logs-to-stdout) shows the same files writing JSON lines; both variants were run again
for that, with `@tanstack/react-router` 1.171.0 and a page opened in headless Chromium.
[[Server and Client Apps]] explains the setup and the choices; this page is the files.

```sh
npm install @sebesjoberg/logkit
```

`src/lib/log.ts`:

```ts
import { createTelemetry } from "@sebesjoberg/logkit";
import { getAppSinks } from "@sebesjoberg/logkit/otlp";

export const sinks = getAppSinks({
  serviceName: "shop-web",
  otlpEndpoint: () => process.env.OTLP_ENDPOINT,
});

export const telemetry = createTelemetry({
  category: "app",
  sinks: [sinks.console, sinks.logs],
  spans: sinks.spans,
});
export const { logger, fetch: tracedFetch } = telemetry;
```

`process` does not exist in the browser under Vite. `otlpEndpoint` is a function that is only called on the
server, so the line above is safe in a module the browser loads too.

`src/routes/api/logkit.ts`:

```ts
import { createFileRoute } from "@tanstack/react-router";
import { createRelayHandler } from "@sebesjoberg/logkit/server";
import { logger } from "../../lib/log";
import { readSession } from "../../lib/session";

const relay = createRelayHandler({
  otlpEndpoint: process.env.OTLP_ENDPOINT ?? "http://localhost:4318",
  resource: { "service.name": "shop-browser" },
  identify: async (request) => {
    const session = await readSession(request);
    return session && { "user.id": session.userId, tenant: session.tenant };
  },
  onError: (error) => logger.error("Could not forward browser telemetry", error),
});

export const Route = createFileRoute("/api/logkit")({
  server: { handlers: { POST: ({ request }) => relay(request) } },
});
```

`readSession` is yours. Returning `undefined` answers 401. The `server` part of a route is left out of the
browser bundle, so the relay and what it imports stay on the server.

A server route of your own that joins the browser's trace:

```ts
import { createFileRoute } from "@tanstack/react-router";
import { traceProperties } from "@sebesjoberg/logkit/node";
import { logger } from "../../lib/log";

export const Route = createFileRoute("/api/orders")({
  server: {
    handlers: {
      GET: ({ request }) => {
        const log = logger.child("orders").with(traceProperties(request.headers.get("traceparent")));
        log.error("Could not load the orders of {Customer}", { Customer: "c-7" });
        return Response.json({ error: "unavailable" }, { status: 500 });
      },
    },
  },
});
```

## Logs to stdout

When Alloy or Promtail collects the container's stdout, the server writes the logs there as JSON lines and pushes
only the spans. In `src/lib/log.ts`, add `logs: "stdout"`:

```ts
export const sinks = getAppSinks({
  serviceName: "shop-web",
  logs: "stdout",
  otlpEndpoint: () => process.env.OTLP_ENDPOINT, // spans only
});
```

In `src/routes/api/logkit.ts`, give the relay a `logs` sink, so the browser's records go to the same stdout:

```ts
import { getConsoleSink, jsonLines } from "@sebesjoberg/logkit";

const relay = createRelayHandler({
  logs: getConsoleSink({ formatter: jsonLines() }),
  otlpEndpoint: process.env.OTLP_ENDPOINT ?? "http://localhost:4318", // the browser's spans
  resource: { "service.name": "shop-browser" },
  identify: async (request) => {
    const session = await readSession(request);
    return session && { "user.id": session.userId, tenant: session.tenant };
  },
  onError: (error) => logger.error("Could not forward browser telemetry", error),
});
```

`sinks: [sinks.console, sinks.logs]` stays as it is: on the server `sinks.console` then writes nothing, so every
line is JSON. In the run, `vite preview` wrote one JSON line per record after its own two start-up lines: the
server route's `ERROR` and the server render as `shop-web`, the page's records as `shop-browser` with `user.id`
and `tenant`, and the page's span reached the collector with the server line's trace id. [[Push or Scrape]] has
the Alloy config and the duplicate to avoid.

`@tanstack/react-router` must be the version `@tanstack/react-start` depends on. With 1.170.1 of both,
`react-start` brought its own `react-router` 1.171.0, and `vite preview` answered every page with 500: "The
requested module '@tanstack/router-core' does not provide an export named `_getRenderedMatches`".

The status codes are those of the [[Next.js|Recipe Next.js]] recipe, except that a request that is not `POST`
is answered by the router and not by the relay. The 413 arrived after 80 KB of an upload that did not stop.

## What this does not do

- Authenticate. `readSession` is yours, and so is the CSRF protection the rest of your API has.
- Rate-limit. Do it in `identify` and return `new Response(null, { status: 429 })`: the sink retries that.
- Retry. A batch the collector does not take is lost, and `onError` is called.
- Flush on a serverless platform. `await telemetry.flush()` before a server route returns where the platform stops
  a function once it has answered. That was not needed, and not tried, on `vite preview`.

Everything the handler checks and all of its options are in [[Backend Endpoint]].
