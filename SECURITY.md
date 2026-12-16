# Security policy

## Supported versions

Only the latest minor version gets security fixes.

## Reporting a vulnerability

Report it through GitHub's private vulnerability reporting:
<https://github.com/sebesjoberg/logkit/security/advisories/new>. Do not open a public issue for it.

Include the version, the runtime (browser or server, and which), what an attacker can do, and the smallest
example that shows it.

You get an acknowledgement within a week, and a fix or an assessment after that. There is no bounty.

## Trust boundary

Records sent from a browser are untrusted input: anyone can post anything to the endpoint that receives them.
`parseLogBatch` and `parseSpanBatch` in `@sebesjoberg/logkit/server` are the validation points. They limit sizes and
nesting and remove unknown fields and prototype keys. Authentication, rate limiting and stamping the user from the session are the
endpoint's job; see the [Backend Endpoint](https://github.com/sebesjoberg/logkit/wiki/Backend-Endpoint) page.
A way past `parseLogBatch`, or a way to make the logger throw into the application, is a vulnerability.
