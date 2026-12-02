# Collector

The OpenTelemetry Collector that the front desk sends its traces, metrics and logs to, over OTLP/HTTP. It runs as the `otel` deployment on an Amp Box (`.amp/box-deploy.json` at the repository root names it), and deploys with `amp boxes deploy collector` from a pushed `main`. Pushing alone does not deploy it.

- `config.yaml` is the collector's configuration. It takes OTLP over HTTP on the deployment's `PORT`, with the token in the `OTEL_TOKEN` deployment secret (`Authorization: Bearer <token>`).
- `errors.ts` is the error desk on `127.0.0.1:14318`; it reads traces back from OpenObserve for its reports. The collector passes it every failed span and every log record at ERROR or worse.
- The front desk sends here when its Fly secrets set `OTEL_EXPORTER_OTLP_ENDPOINT` to the deployment URL and `OTEL_EXPORTER_OTLP_HEADERS` to `Authorization=Bearer <token>`.

## Data

The collector keeps nothing itself: it sends everything to OpenObserve, the `observe` deployment on the same Box (`observe/AGENTS.md` says how to query it). `errors.sqlite` in `$AMP_DEPLOYMENT_DATA_DIRECTORY` holds the error groups (`errors`) and their latest 50 occurrences each (`occurrences`).

## Error groups

`errors.ts` groups errors by a fingerprint of the service, whether it is a span or a log record, the exception type, and the message with ids, numbers and quoted values taken out. A failed Effect span's parents fail with the same message, so they join the child's group.

A group is reported to `ERROR_WEBHOOK_URL` (a deployment secret) a minute after it first shows up, when the rest of its trace has reached OpenObserve, and again when it fails after it was marked fixed. It sends at most one report every 10 seconds. A report is a JSON object: the group (`fingerprint`, `service`, `kind`, `name`, `type`, `message`, `count`, `firstSeen`, `lastSeen`, `status`, `regression`), `latest` (the latest occurrence with its attributes and stack trace), and `trace` (the spans and log records of that occurrence's trace, without attributes). `id` is unique per report and is also its `idempotency-key` header.

Read and change the groups with `q` from `observe/AGENTS.md`: `q errors` (open groups; `fixed`, `ignored` or `all`), `q error FINGERPRINT` (one group with its latest 10 occurrences), `q fixed FINGERPRINT "fixed in <commit>"`, `q ignore FINGERPRINT "why it is expected"` and `q reopen FINGERPRINT`, and `q trace TRACE_ID` for the whole trace of an occurrence.

Mark a group fixed once its fix is deployed, so a recurrence is reported as a regression. Mark it ignored when it is expected, such as a Slack call that is meant to fail; an ignored group is counted but never reported again.
