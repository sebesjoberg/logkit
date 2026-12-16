# Recipe: Fastify

An endpoint for [Fastify](https://fastify.dev/) 5 that receives the log records and the spans a browser sends,
stamps them with who the user is and forwards them to an OpenTelemetry collector. It was run on Fastify 5.12.10.

```sh
npm install fastify @sebesjoberg/logkit
```

```ts
import Fastify from "fastify";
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
const relayOnNode = toNodeHandler(relay);

const app = Fastify();

// A plugin of its own, so that only this route gets its body unread. Other routes keep Fastify's parsers.
app.register(async (scope) => {
  scope.removeAllContentTypeParsers();
  scope.addContentTypeParser("*", (_request, _payload, done) => done(null));
  scope.post("/api/logkit", (request, reply) => {
    reply.hijack();
    return relayOnNode(request.raw, reply.raw);
  });
});

await app.listen({ port: Number(process.env.PORT ?? 3000) });
```

Fastify reads and parses a body before the route runs. The plugin turns that off for this one route, and
`reply.hijack()` lets the relay write the answer itself, so the relay's own cap and checks apply. Without the
plugin, Fastify's parser reads the body first and every batch was answered 500 at once, with the reason in the
answer and on the console.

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
