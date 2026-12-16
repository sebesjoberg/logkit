# Recipe: Next.js

A [Next.js](https://nextjs.org/) App Router application that logs from server and client code with one
`log.ts`, and a route handler that relays the browser's records and spans to an OpenTelemetry collector. It was
run on Next.js 16.5.2 with `next build` and `next start`. [[Server and Client Apps]] explains the setup and the
choices; this page is the files.

```sh
npm install @sebesjoberg/logkit
```

`lib/log.ts`:

```ts
import { createLogger, createTracedFetch, getConsoleSink } from "@sebesjoberg/logkit";
import { getAppSinks } from "@sebesjoberg/logkit/otlp";

export const sinks = getAppSinks({
  serviceName: "shop-web",
  otlpEndpoint: () => process.env.OTLP_ENDPOINT,
});

export const logger = createLogger({ category: "app", sinks: [getConsoleSink(), sinks.logs] });
export const tracedFetch = createTracedFetch({ logger, spans: sinks.spans });
```

`app/api/logkit/route.ts`:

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

`readSession` is yours: `cookies()` from `next/headers`, or your auth library. Returning `undefined` answers 401.
Import `logger` and `tracedFetch` from `@/lib/log` in any server or client component, route handler or server
action.

| Request                                              | Answer                                  |
| ---------------------------------------------------- | --------------------------------------- |
| A valid batch, as `application/json` or `text/plain` | 204                                     |
| Not `POST`                                           | 405                                     |
| Another content type                                 | 415                                     |
| No session                                           | 401, before the body is read            |
| A body over 64 KiB, with or without `Content-Length` | 413, while the upload is still arriving |
| Not JSON, or not a batch                             | 400 with `{ code, message }`            |

## The body cap

A route handler has no body size limit of its own: `request.text()` reads whatever is sent. The relay reads the
stream itself and stops at 64 KiB. A client that sent a chunked body without stopping got its 413 after 80 KB.

Two things take that protection away, measured on Next.js 16.5.2 with an earlier version of this recipe:

- When `proxy.ts` runs for the request, Next.js buffers the body first, up to `proxyClientMaxBodySize` (10 MB
  by default). Leave `/api/logkit` out of the proxy's `matcher`, or cap the body in front of Next.js.
- With `export const runtime = "edge"`, which Next.js 16 marks as deprecated, the body is buffered the same way:
  the 413 reaches the client only after the upload ends.

## What this does not do

- Authenticate. `readSession` is yours, and so is the CSRF protection the rest of your API has. If that is a
  token in a header, build the browser's sinks yourself with `getHttpSink({ url, headers })` and
  `getHttpSpanSink({ url, headers })` instead of `getAppSinks`.
- Rate-limit. Do it in `identify` and return `new Response(null, { status: 429 })`: the sink retries that.
- Retry. A batch the collector does not take is lost, and `onError` is called.

Everything the handler checks and all of its options are in [[Backend Endpoint]].
