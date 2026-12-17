# Push or scrape

Logs reach Loki one of two ways. **Push:** the application sends them as OTLP to a collector. **Scrape:** the
application writes them to stdout, and Alloy or Promtail reads the container's output and sends it on. Spans are
always pushed; no scraper reads spans from stdout.

logkit does both, with one rule for an application that runs code in the browser and on its own server: **the
browser always goes through the server, and the server decides where logs go.**

| Code that runs in | Logs, pushed         | Logs, scraped                                          | Spans                |
| ----------------- | -------------------- | ------------------------------------------------------ | -------------------- |
| The server        | OTLP, directly       | JSON lines to stdout                                   | OTLP, directly       |
| The browser       | the relay, then OTLP | the relay, then the same stdout, stamped by `identify` | the relay, then OTLP |

## Which to choose

**Scrape** when the application runs in containers or Kubernetes and something already collects their output.
The lines are on disk before anything is sent over the network, so a collector that is down loses nothing, and
the process never waits for one. What does not come from logkit is collected too: the framework's start-up
lines, a crash's stack trace, a library that writes with `console.log`.

**Push** when there is no scraper, or no stdout you can reach: a serverless platform such as Vercel keeps the
output in its own log. Push also suits a setup that sends everything to one OTLP endpoint and wants nothing else
to run.

Choose one per application. The [duplicate trap](#the-duplicate-trap) below is what happens with both.

## Scrape: two settings

`lib/log.ts`, imported by server and client code alike:

```ts
import { createTelemetry } from "@sebesjoberg/logkit";
import { getAppSinks } from "@sebesjoberg/logkit/otlp";

export const sinks = getAppSinks({
  serviceName: "shop-web",
  logs: "stdout",
  otlpEndpoint: () => process.env.OTLP_ENDPOINT, // spans only
});

export const telemetry = createTelemetry({
  category: "app",
  sinks: [sinks.console, sinks.logs],
  spans: sinks.spans,
});
export const { logger, fetch: tracedFetch } = telemetry;
```

The relay, `app/api/logkit/route.ts` in Next.js:

```ts
import { after } from "next/server";
import { getConsoleSink, jsonLines } from "@sebesjoberg/logkit";
import { createRelayHandler } from "@sebesjoberg/logkit/server";
import { logger } from "@/lib/log";
import { readSession } from "@/lib/session";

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

On the server, `sinks.logs` writes every record as one JSON line with `console.log`, with `service.name` on it,
and `sinks.console` writes nothing, so a record is in stdout once and every line logkit writes is JSON. In the
browser, `sinks.console` is the console with its expandable properties, and `sinks.logs` posts to the relay,
which writes the records to the same stdout with `user.id`, `tenant` and `service.name: "shop-browser"` first:
a browser cannot claim to be `shop-web`, nor push them out of the line with more properties than it keeps. A line looks like this, the fields are described under
[[Sinks#jsonlines|Sinks]]:

```text
{"timestamp":"2026-12-17T08:17:03.306Z","severity_text":"WARN","severity_number":13,"body":"Order 1042 is late","log.record.template":"Order {OrderId} is late","scope.name":"app.orders","user.id":"u-42","tenant":"acme","service.name":"shop-browser","OrderId":1042}
```

The server writes JSON lines on a developer's machine too, as pino does. What you see locally is what the
scraper gets, and there is no switch to forget in production. See [Reading JSON lines during
development](#reading-json-lines-during-development).

## The Alloy config

This config was run with Alloy 1.23.0 and Loki 3.7.11 in Docker, next to a Next.js 16.5.3 application made of the
files of the [[Next.js|Recipe Next.js]] recipe, with a stand-in `readSession`, built with `next build` and started
with `next start` in a container with the label `logs=json`. A page was opened in headless Chromium. It keeps only containers with that label, reads each line as JSON, takes the record's own time
and makes two labels with few values, `level` and `service_name`. Everything else stays in the line.

```alloy
// Logs: scrape the stdout of every container labelled logs=json, read each line as JSON, send it to Loki.
discovery.docker "containers" {
  host = "unix:///var/run/docker.sock"
}

discovery.relabel "json_logs" {
  targets = discovery.docker.containers.targets

  rule {
    source_labels = ["__meta_docker_container_label_logs"]
    regex         = "json"
    action        = "keep"
  }

  rule {
    source_labels = ["__meta_docker_container_name"]
    regex         = "/(.*)"
    target_label  = "container"
  }
}

loki.source.docker "json_logs" {
  host       = "unix:///var/run/docker.sock"
  targets    = discovery.relabel.json_logs.output
  forward_to = [loki.process.json_lines.receiver]
}

loki.process "json_lines" {
  stage.json {
    expressions = {
      timestamp    = "timestamp",
      level        = "severity_text",
      service_name = "\"service.name\"",
    }
  }

  stage.timestamp {
    source = "timestamp"
    format = "RFC3339"
  }

  // Two labels with few values. Everything else stays in the line: query it with | json.
  stage.labels {
    values = {
      level        = "",
      service_name = "",
    }
  }

  forward_to = [loki.write.local.receiver]
}

loki.write "local" {
  endpoint {
    url = "http://loki:3100/loki/api/v1/push"
  }
}

// Spans: logkit pushes them as OTLP, to Tempo or wherever traces go. Here they are printed to Alloy's own log.
otelcol.receiver.otlp "default" {
  http {
    endpoint = "0.0.0.0:4318"
  }

  output {
    logs   = [otelcol.exporter.debug.default.input]
    traces = [otelcol.exporter.debug.default.input]
  }
}

otelcol.exporter.debug "default" {
  verbosity = "detailed"
}
```

`otelcol.exporter.debug` prints the spans to Alloy's own log, which is how the run checked that they arrived; it
is experimental, so Alloy ran with `--stability.level=experimental`. In production send them to your trace
backend with `otelcol.exporter.otlp` instead. Loki then held, for one page view and one failing request:

| `service_name` | `level` | `body`                                                      |
| -------------- | ------- | ----------------------------------------------------------- |
| `shop-web`     | `ERROR` | `Could not load the orders of c-7`                          |
| `shop-browser` | `INFO`  | `Rendering the order list`                                  |
| `shop-browser` | `WARN`  | `Order 1042 is late`, sent with `service.name: "shop-web"`  |
| `shop-browser` | `WARN`  | `Request GET /api/orders returned 500`, with the same trace |

The browser's span arrived at Alloy as OTLP, with `service.name: shop-browser`, `user.id` and `tenant`, and the
trace id of the server's `ERROR` line. A query reads the properties as fields:

```logql
{service_name="shop-browser"} | json | tenant="acme" | OrderId="1042"
```

Next.js writes a few lines of its own when it starts, such as `▲ Next.js 16.5.3`. They are not JSON, so they
reach Loki as they are, without the two labels.

## The duplicate trap

An application that pushes its logs as OTLP **and** whose container is scraped gets every server record into
Loki twice: once from the collector, and once from stdout. The stdout copy is the console sink's layout, meant
for people. In the run above, with `logs: "otlp"` and the container still scraped, one `ERROR` record reached the collector
as OTLP, and its readable form was scraped into Loki as five entries, one per line of the properties Node
printed, none of them JSON and none with the `level` label.

- With `logs: "stdout"`, do not also push logs. `getAppSinks` sends only spans to `otlpEndpoint` then, and its
  `console` writes nothing on the server, so stdout holds each record once.
- With `logs: "otlp"`, keep the container out of the scraper. That is why the config above keeps only containers
  labelled `logs=json`: scraping is something a container opts into. A cluster-wide scraper, such as the one a
  Kubernetes monitoring chart installs, collects every pod by default, so exclude the pods that push.
- Do not add `getConsoleSink()` next to `sinks.logs` yourself. With `logs: "stdout"` every record would reach
  stdout twice, once readable and once as JSON. Use `sinks.console`, which knows.

## Reading JSON lines during development

Pipe the server through [jq](https://jqlang.org/), which shows a line that is not JSON as it is:

```sh
npm run dev | jq -R -r '. as $line | try (fromjson | "\(.timestamp[11:23]) \(.severity_text) [\(."scope.name")] \(.body)") catch $line'
```

```text
▲ Next.js 16.5.3
08:17:03.323 ERROR [app.orders] Could not load the orders of c-7
08:17:03.306 WARN [app.orders] Order 1042 is late
```

`jq -R 'fromjson? // .'` prints each record in full instead. The command was run on the output of `next start`
above, with jq 1.6. To read them in Grafana instead, use `logs: "otlp"` in development with a local collector,
such as the `grafana/otel-lgtm` image, and `logs: "stdout"` where the application is deployed.

A browser's records are in its developer tools as before: `sinks.console` is the default layout there, whatever
`logs` says.
