# Recipe: Hono

An endpoint for [Hono](https://hono.dev/) that receives the log records and the spans a browser sends, stamps
them with who the user is and forwards them to an OpenTelemetry collector. It was run on Hono 5.0.3 with
`@hono/node-server` 2.1.13.

```sh
npm install hono @hono/node-server @sebesjoberg/logkit
```

```ts
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { createRelayHandler } from "@sebesjoberg/logkit/server";
import { readSession } from "./session.js";

const relay = createRelayHandler({
  otlpEndpoint: process.env.OTLP_ENDPOINT ?? "http://localhost:4318",
  resource: { "service.name": "shop-browser" },
  identify: async (request) => {
    const session = await readSession(request);
    return session && { "user.id": session.userId, tenant: session.tenant };
  },
  onError: (error) => console.error("Could not forward browser telemetry", error),
});

const app = new Hono();

app.post("/api/logkit", (c) => relay(c.req.raw));

serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3000) });
```

Hono's request is a web `Request`, so the relay is mounted as it is. `serve` is the Node adapter. On Bun, Deno
or a worker, export `app` the way that runtime expects. On Cloudflare Workers, pass the execution context so the
forward is not cut short: `relay(c.req.raw, c.executionCtx)`. That line was not run on Workers.

| Request                                              | Answer                                  |
| ---------------------------------------------------- | --------------------------------------- |
| A valid batch, as `application/json` or `text/plain` | 204                                     |
| Another content type                                 | 415                                     |
| No session                                           | 401, before the body is read            |
| A body over 64 KiB, with or without `Content-Length` | 413, while the upload is still arriving |
| Not JSON, or not a batch                             | 400 with `{ code, message }`            |

## In the browser

```ts
import { createLogger, createTracedFetch, getHttpSink, getHttpSpanSink } from "@sebesjoberg/logkit";

const spans = getHttpSpanSink({ url: "/api/logkit" });

export const logger = createLogger({ category: "app", sinks: [getHttpSink({ url: "/api/logkit" })] });
export const tracedFetch = createTracedFetch({ logger, spans });
```

Records and spans go to the same URL. A request made with `tracedFetch` that fails is logged with the trace id
of its span, so the two can be found together.

## What this does not do

- Authenticate. `readSession` is yours: look the session up from the cookie or the bearer token, and return
  `undefined` for a caller you do not know. Add the CSRF protection the rest of your API has.
- Rate-limit. Do it in `identify` and return `new Response(null, { status: 429 })`: the sink retries that.
- Retry. A batch the collector does not take is lost, and `onError` is called.

Everything the handler checks and all of its options are in [[Backend Endpoint]].
