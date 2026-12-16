# Recipe: Express

An endpoint for [Express](https://expressjs.com/) 5 that receives the log records and the spans a browser sends,
stamps them with who the user is and forwards them to an OpenTelemetry collector. It was run on Express 5.3.0.

```sh
npm install express @sebesjoberg/logkit
npm install --save-dev @types/express
```

```ts
import express from "express";
import { toNodeHandler } from "@sebesjoberg/logkit/node";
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

const app = express();

// Before any body parser: the relay reads the body itself and stops at its cap.
app.post("/api/logkit", toNodeHandler(relay));

app.listen(Number(process.env.PORT ?? 3000));
```

`createRelayHandler` does the work, and `toNodeHandler` adapts it to Express. `identify` gets a web `Request` with
the headers of the Express request, not the Express object, so look the session up from the cookie or the token
there.

Mount the relay before `express.json()` and other body parsers. Behind `express.json()`, a JSON batch was
answered 500 at once, with the reason in the answer and on the console, because the parser had already read the
body; a `text/plain` beacon, which that parser leaves alone, still got its 204.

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
