logkit follows [Semantic Versioning](https://semver.org/). While the version is `0.x`, a breaking change raises the
minor and everything else the patch. This page says what is expected to stay as it is, what may still change, and
what has to be true before 1.0.

## Stable in practice

These have a settled shape. A breaking change to them is announced in the release notes and avoided where a
compatible addition does the job.

- `createLogger` and its options, the `Logger` methods (`debug`, `info`, `log`, `warn`, `error`, `child`, `with`),
  `flush` and `dispose`.
- The `Sink` and `LogRecord` types, and the built-in console, memory and HTTP sinks.
- The wire format that the HTTP sink posts and `parseLogBatch` reads. A backend written for one `0.x` version keeps
  accepting batches from later ones: fields are only added.
- The `TextFormatter` type, and the line `jsonLines()` writes: the names and meaning of its fixed fields
  (`timestamp`, `severity_text`, `severity_number`, `body`, `log.record.template`, `scope.name`, `trace_id`,
  `span_id`) and the properties at the top level. As with the wire format, fields are only added, so a query or a
  scraper's pipeline written for one `0.x` version keeps working with later ones.

## May still change

- `createBatchingSink` options and the retry behaviour.
- The OTLP sink and the OTLP mapping, which follow the OpenTelemetry logs data model.
- Tracing: `createTelemetry` and its spans, the span sinks, `parseSpanBatch` and the format span batches are
  posted in. Its scope is meant to stay small; see [[Tracing]].
- `sampled`.
- The `@sebesjoberg/logkit/node` entry point.
- `getFaroSinks` and the `@sebesjoberg/logkit/faro` entry point, which are new, and the Faro mapping. The receivers
  that read the payload are young too: the Collector's `faroreceiver` is alpha and Alloy's `otelcol.receiver.faro`
  is public preview, so what they make of a payload may change.
- `createRelayHandler`, `toNodeHandler`, `getAppSinks`, `getHttpSinks` and `getOtlpHttpSinks`, which are new:
  their options may be renamed or added to.
- The lint rules: new reports can appear in a minor version, so pin the version if lint failures must not surprise
  you.
- The default console layout and what `pretty()` writes, which are for people. If a tool reads the lines, use
  `jsonLines()`.

## Before 1.0

- The package has been used in at least one production application, in the browser and on a server.
- No open issue labelled `breaking`.
- Every public export has TSDoc and appears in the [API reference](https://sebesjoberg.github.io/logkit/).
- The supported runtimes are tested in CI as they are documented on [[Browser and Server]].

## After 1.0

- A breaking change raises the major version.
- Something to be removed is first marked `@deprecated` for at least one minor version, with the replacement
  named in the comment and in the release notes.
- The wire format gets a version field before it changes in an incompatible way, and `parseLogBatch` keeps reading
  the previous version for one major.

## Supported versions

Fixes go into the latest minor version only. Security reports are handled as described in
[SECURITY.md](https://github.com/sebesjoberg/logkit/blob/main/SECURITY.md).
