# Recipe: Faro receiver

The browser sends its log records and spans in one request straight to a collector, with no route on your own
server. The request carries [Grafana Faro](https://grafana.com/oss/faro/)'s payload format, which two receivers
read: `faroreceiver` in the OpenTelemetry Collector (contrib) and `otelcol.receiver.faro` in Alloy. Both turn it
into OTLP logs and traces. This was run on `otel/opentelemetry-collector-contrib` 0.167.0 and `grafana/alloy`
v1.23.0.

Read [What this does not do](#what-this-does-not-do) before you choose it.

## In the browser

```ts
import { createLogger, createTracedFetch } from "@sebesjoberg/logkit";
import { getFaroSinks } from "@sebesjoberg/logkit/faro";

const sinks = getFaroSinks({
  url: "https://faro.example.com/",
  app: { name: "shop-web", version: "1.4.0", environment: "production" },
});

export const logger = createLogger({ category: "app", sinks: [sinks.logs] });
export const tracedFetch = createTracedFetch({ logger, spans: sinks.spans });
```

`app.name` becomes `service.name` of the logs and the spans. The options and the mapping are on [[Sinks]].

## OpenTelemetry Collector

The receiver is in the contrib distribution only. It takes `POST` on any path of its endpoint.

```yaml
receivers:
  faro:
    endpoint: 0.0.0.0:8027
    cors:
      allowed_origins:
        - https://shop.example.com
      max_age: 7200

exporters:
  otlphttp:
    endpoint: http://backend:4318

service:
  pipelines:
    logs:
      receivers: [faro]
      exporters: [otlphttp]
    traces:
      receivers: [faro]
      exporters: [otlphttp]
```

List your page's origins in `cors`, as for the OTLP receiver; see [[Server and Client Apps]]. The receiver
answers a preflight from a listed origin with `Access-Control-Allow-Credentials: true`, which the page-leave
beacon needs. A request header other than `Content-Type`, such as an API key, must be listed in
`cors.allowed_headers` too, or the preflight refuses it.

| Request                                            | Answer                                |
| -------------------------------------------------- | ------------------------------------- |
| A payload as `application/json`                    | 202                                   |
| `text/plain`, or `application/json; charset=utf-8` | 415                                   |
| A `context` value that is not a string             | 400, and the whole batch is discarded |

The sinks send `application/json` and only strings in `context`, the beacon included.

## Severity and time

The receiver puts each log into one [logfmt](https://brandur.org/logfmt) line as the body:

```text
timestamp=2026-12-16T15:16:54.725Z kind=log level=warn message="Order 42 is late" context_log.record.template="Order {orderId} is late" context_logkit.category=app.orders context_orderId=42 traceID=4527a8bfa30e8dee79ed495e077ff363 spanID=8b64a648e9f3e5b3 app_name=shop-web app_version=1.4.0 app_environment=production browser_mobile=false
```

The trace id and span id are set on the log. The severity and the log's time are not: they are only in the line.
Loki's `logfmt` parser reads the line as it is. For other backends, a `transform` processor can lift the fields
out:

```yaml
processors:
  transform/faro:
    log_statements:
      - statements:
          - merge_maps(log.attributes, ParseKeyValue(log.body, "=", " "), "upsert") where log.attributes["kind"] == "log"
          - set(log.severity_text, ToUpperCase(log.attributes["level"])) where log.attributes["level"] != nil
          - set(log.severity_number, SEVERITY_NUMBER_DEBUG) where log.attributes["level"] == "debug"
          - set(log.severity_number, SEVERITY_NUMBER_INFO) where log.attributes["level"] == "info"
          - set(log.severity_number, SEVERITY_NUMBER_WARN) where log.attributes["level"] == "warn"
          - set(log.severity_number, SEVERITY_NUMBER_ERROR) where log.attributes["level"] == "error"
          - set(log.time, Time(log.attributes["timestamp"], "%Y-%m-%dT%H:%M:%S.%LZ")) where IsMatch(log.attributes["timestamp"], "\\.")
          - set(log.time, Time(log.attributes["timestamp"], "%Y-%m-%dT%H:%M:%SZ")) where log.attributes["timestamp"] != nil and not IsMatch(log.attributes["timestamp"], "\\.")
          - set(log.body, log.attributes["message"]) where log.attributes["message"] != nil
          - delete_matching_keys(log.attributes, "^(message|level|timestamp|traceID|spanID)$")
```

Add `processors: [transform/faro]` to the `logs` pipeline. The log then has its severity, its time, the message
as its body, and each `context_` entry as an attribute. Two things stay as they are in the line: a quote inside
a value keeps its backslash, and a stack keeps `\n` as two characters. The receiver drops a time's fraction when
it is `.000`, which is why there are two `Time` statements.

## Alloy

Alloy wraps the same receiver, so the payload and the result are the same. The component is public preview, so
Alloy must run with `--stability.level=public-preview`.

```alloy
otelcol.receiver.faro "browser" {
  endpoint = "0.0.0.0:8027"

  cors {
    allowed_origins = ["https://shop.example.com"]
    max_age         = 7200
  }

  output {
    logs   = [otelcol.exporter.otlphttp.backend.input]
    traces = [otelcol.exporter.otlphttp.backend.input]
  }
}

otelcol.exporter.otlphttp "backend" {
  client {
    endpoint = "http://backend:4318"
  }
}
```

`cors` takes `allowed_headers` as well. `otelcol.processor.transform` takes the statements above.

## What this does not do

- Nothing vouches for the sender. Anyone who can reach the receiver can post any log and any `app.name`. The
  service name, and anything in `context`, are whatever the browser says. An API key in page code is public. To
  stamp who the user is, send through your own server instead; see [[Server and Client Apps]].
- Both receivers are young: `faroreceiver` is alpha and `otelcol.receiver.faro` is public preview. What they
  make of a payload may change between versions.
- Faro's `exceptions`, `events` and `measurements` are not sent. An error is a log with `error.name`,
  `error.message` and `error.stack` in its `context`.
