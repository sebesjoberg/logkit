# Server and client apps

In Next.js, TanStack Start and frameworks like them, the same modules run in the browser and on your server. This
page shows how to log from both with one `log.ts`, and get the browser's records and spans to an OpenTelemetry
collector.

## Which setup

**Direct.** The browser sends OTLP straight to the collector. There is nothing to add to your server, and the
same sink works on both sides. Use it for an internal tool, or when you are fine with telemetry nobody vouches
for. See [Direct to the collector](#direct-to-the-collector) for what it costs.

**Relayed.** The browser posts to a route of your own application, which stamps who the user is and forwards to
the collector. The collector stays private and the identity can be trusted. This is two small files, shown next.

Either way the logs are pushed as OTLP. If your containers' stdout is collected by Alloy or Promtail instead, the
relayed setup writes the logs there as JSON lines and pushes only the spans: see
[Logs to stdout](#logs-to-stdout-instead) below, and [[Push or Scrape]] for how to choose.

## Relayed: two files

`lib/log.ts`, imported by server and client code alike:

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

`app/api/logkit/route.ts`, the relay, in Next.js:

```ts
import { after } from "next/server";
import { createRelayHandler } from "@sebesjoberg/logkit/server";
import { logger } from "@/lib/log";
import { readSession } from "@/lib/session";

export const POST = createRelayHandler({
  otlpEndpoint: process.env.OTLP_ENDPOINT ?? "http://localhost:4318",
  resource: { "service.name": "shop-browser" },
  identify: async (request) => {
    const session = await readSession(request);
    return session && { "user.id": session.userId, tenant: session.tenant };
  },
  onError: (error) => logger.error("Could not forward browser telemetry", error),
  waitUntil: after,
});
```

`readSession` is yours: look the session up from the cookie or with your auth library, and return `undefined`
for a caller you do not know. `session && { ... }` is then not an object, and the relay answers 401: only a
plain object of attributes lets a request in. That is all the setup. Now log anywhere:

```tsx
"use client";

import { useEffect, useState } from "react";
import { logger, tracedFetch } from "@/lib/log";

const log = logger.child("orders");

export function Orders() {
  const [status, setStatus] = useState("loading");
  log.info("Rendering the order list");

  useEffect(() => {
    log.warn("Order {OrderId} is late", { OrderId: 1042 });
    tracedFetch("/api/orders").then((response) => setStatus(String(response.status)));
  }, []);

  return <p id="status">{status}</p>;
}
```

The same `logger` works in a server component, a route handler and a server action.

### What each side does

`getAppSinks` looks at where it runs, so `log.ts` never checks for a browser itself.

| Where     | Logs and spans go                                 | `sinks.console`                                 | Service name                |
| --------- | ------------------------------------------------- | ----------------------------------------------- | --------------------------- |
| A browser | to `/api/logkit`, and from there to the collector | the console, properties expandable in dev tools | the relay's: `shop-browser` |
| A server  | straight to the collector, as OTLP                | the console's readable layout, to stdout        | `serviceName`: `shop-web`   |

When `otlpEndpoint` returns `undefined`, the server sends nothing, which suits development without a collector.

- `otlpEndpoint` is a function so that it is only called on a server. The browser never evaluates
  `process.env`, which matters in Vite, where `process` does not exist in the browser.
- A client component is also rendered on the server. What it logs during that render goes the server's way; what
  it logs in the browser goes through the relay. You do not have to think about which.
- The two service names differ on purpose, so a trace shows the browser and the server as two services.
- Only a page counts as a browser. In a web worker `getAppSinks` takes the server's way, so build the sinks
  yourself there.
- The browser bundle carries both paths. The whole `otlp` entry is about 5 kB gzipped.

| `getAppSinks` option | Default         | Meaning                                                               |
| -------------------- | --------------- | --------------------------------------------------------------------- |
| `serviceName`        | required        | `service.name` of what the server sends.                              |
| `logs`               | `"otlp"`        | Where the server's records go: `"otlp"` or `"stdout"`, as JSON lines. |
| `otlpEndpoint`       | required        | `() => string \| undefined`: the collector's base URL, on the server. |
| `otlpHeaders`        | none            | `() => Record<string, string>`: the collector's credentials.          |
| `relayUrl`           | `"/api/logkit"` | Where the browser posts.                                              |

It returns `{ console, logs, spans, flush, dispose }`; `console` is described in the table above. In a browser these are the sinks of `getHttpSinks`: records and
spans share one batch, so the page sends one request, and one beacon when it is hidden, for both. On a server
they are two OTLP sinks, because a collector takes logs and traces at two URLs. `flush()` and `dispose()` act on
both sinks. The relay handler and its options are described in [[Backend Endpoint]].

### Logs to stdout instead

In a container whose stdout Alloy or Promtail collects, let the server write the logs there and push only the
spans. `lib/log.ts` gets `logs: "stdout"`:

```ts
export const sinks = getAppSinks({
  serviceName: "shop-web",
  logs: "stdout",
  otlpEndpoint: () => process.env.OTLP_ENDPOINT, // spans only
});
```

and the relay gets a `logs` sink, so the browser's records go to the same stdout:

```ts
import { getConsoleSink, jsonLines } from "@sebesjoberg/logkit";

export const POST = createRelayHandler({
  logs: getConsoleSink({ formatter: jsonLines() }),
  otlpEndpoint: process.env.OTLP_ENDPOINT ?? "http://localhost:4318", // the browser's spans
  resource: { "service.name": "shop-browser" },
  identify: async (request) => {
    const session = await readSession(request);
    return session && { "user.id": session.userId, tenant: session.tenant };
  },
  onError: (error) => logger.error("Could not forward browser telemetry", error),
  waitUntil: after,
});
```

The rest stays as it is, `sinks: [sinks.console, sinks.logs]` included.

| Where                      | `sinks.logs`           | `sinks.console`              |
| -------------------------- | ---------------------- | ---------------------------- |
| A browser                  | the relay, then stdout | the console, as before       |
| A server, `logs: "otlp"`   | OTLP                   | the readable layout, stdout  |
| A server, `logs: "stdout"` | JSON lines to stdout   | nothing: `logs` writes there |

On the server every record is then one JSON line, on a developer's machine as in production, and the relay sets
`user.id`, `tenant` and `service.name` on the browser's records ahead of their own properties, with the relay's
values winning, so the browser can neither replace them nor push them out of the line. [[Push or Scrape]] has the Alloy config, the duplicate to avoid and how to read the lines
during development.

### One trace from the browser to the server

`tracedFetch` adds a `traceparent` header to same-origin requests and writes a client span. Give the server's
records the same trace id by reading the header where the request is handled:

```ts
import { after } from "next/server";
import { traceProperties } from "@sebesjoberg/logkit/node";
import { logger, telemetry } from "@/lib/log";

export async function GET(request: Request): Promise<Response> {
  const log = logger.child("orders").with(traceProperties(request.headers.get("traceparent")));
  log.error("Could not load the orders of {Customer}", { Customer: "c-7" });
  after(telemetry.flush);
  return Response.json({ error: "unavailable" }, { status: 500 });
}
```

The collector then has, with one trace id:

```text
LOG  [shop-web]     ERROR "Could not load the orders of c-7"      trace=006a09c5...
LOG  [shop-browser] WARN  "Request GET /api/orders returned 500"  trace=006a09c5...  user.id=u-42 tenant=acme
SPAN [shop-browser] "GET"                                         trace=006a09c5...  user.id=u-42 tenant=acme
```

`@sebesjoberg/logkit/node` imports `node:async_hooks`, so keep it out of `log.ts` and of client components. On
the edge runtime, where it cannot be imported, use `parseTraceparent` from the main entry instead:

```ts
import { parseTraceparent } from "@sebesjoberg/logkit";
import { logger, telemetry } from "@/lib/log";

export const runtime = "edge";

export async function GET(request: Request): Promise<Response> {
  const trace = parseTraceparent(request.headers.get("traceparent") ?? "");
  logger.child("edge").with({ traceId: trace?.traceId, spanId: trace?.spanId }).warn("Handled on the edge runtime");
  await telemetry.flush();
  return new Response(null, { status: 204 });
}
```

### Flushing on a serverless platform

A sink sends a batch when it is full or five seconds old. A long-running server needs nothing more. A serverless
function can be stopped as soon as it has answered, so hand it the flush: `after(telemetry.flush)` in Next.js,
as above, or `await telemetry.flush()` before returning. It sends what the log sinks and the span sink hold. The
relay does the same for what it forwards, through its `waitUntil` option.

### TanStack Start

`log.ts` is the same file. The relay is a server route, `src/routes/api/logkit.ts`:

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

Read the header the same way in your own server routes:
`logger.with(traceProperties(request.headers.get("traceparent")))`.

### Other frameworks

The relay takes a web `Request` and returns a `Response`, so it fits any server route that does the same, such
as a SvelteKit `+server.ts` or a React Router resource route. Those two were not run for this page.

## Direct to the collector

```ts
import { createTelemetry } from "@sebesjoberg/logkit";
import { getOtlpHttpSink, getOtlpHttpSpanSink } from "@sebesjoberg/logkit/otlp";

const collector = "https://otel.example.com";
const resource = { "service.name": "shop-web" };

export const telemetry = createTelemetry({
  category: "app",
  sinks: [getOtlpHttpSink({ url: `${collector}/v1/logs`, resource })],
  spans: getOtlpHttpSpanSink({ url: `${collector}/v1/traces`, resource }),
});
export const { logger, fetch: tracedFetch } = telemetry;
```

This module works unchanged in the browser and on the server, with no route to add. What it costs:

- The collector's OTLP/HTTP receiver must be reachable from every browser that runs your page.
- Nothing authenticates the sender. Anyone can post to it.
- The service name, and any user or tenant you add, are whatever the browser says.
- The collector must allow your page's origin:

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
        cors:
          allowed_origins:
            - https://shop.example.com
          max_age: 7200
```

List the origins. A plain `"*"` does not work: the batch sent when a page is left is a beacon, which the browser
sends with credentials, and browsers refuse a wildcard for those. The collector answers with
`Access-Control-Allow-Credentials: true` once `cors` is set, which the beacon needs.

In headless Chromium, with a stand-in collector answering as above, a cross-origin page delivered its records and
spans as `application/json` after one preflight per URL, and the page-leave beacon arrived too. Without
`Access-Control-Allow-Credentials` the beacon's preflight was sent and the batch never followed.

If your pages are served by a backend that is not JavaScript, a third way is to proxy the OTLP request through it
unchanged; see [[ASP.NET Core|Recipe ASP.NET Core]].
