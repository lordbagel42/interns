# Collector

The OpenTelemetry Collector that the front desk sends its traces, metrics and logs to, over OTLP/HTTP. It runs as the `otel` deployment on an Amp Box (`.amp/box-deploy.json` at the repository root names it), and deploys with `amp boxes deploy collector` from a pushed `main`. Pushing alone does not deploy it.

- `config.yaml` is the collector's configuration. It takes OTLP over HTTP on the deployment's `PORT`, with the token in the `OTEL_TOKEN` deployment secret (`Authorization: Bearer <token>`).
- `errors.ts` is the error desk on `127.0.0.1:14318`. The collector passes it every failed span and every log record at ERROR or worse.
- The front desk sends here when its Fly secrets set `OTEL_EXPORTER_OTLP_ENDPOINT` to the deployment URL and `OTEL_EXPORTER_OTLP_HEADERS` to `Authorization=Bearer <token>`.

## Data

Everything is under `$AMP_DEPLOYMENT_DATA_DIRECTORY`:

- `otel/traces.jsonl`, `otel/metrics.jsonl`, `otel/logs.jsonl`: every batch the collector received, one OTLP JSON request per line. The collector rotates them at 100 MB and keeps 20 files or two weeks of each, whichever is less, since the Box has 14 GB free; rotated files have a timestamp in the name.
- `errors.sqlite`: the error groups (`errors`) and their latest 50 occurrences each (`occurrences`).

## Error groups

`errors.ts` groups errors by a fingerprint of the service, whether it is a span or a log record, the exception type, and the message with ids, numbers and quoted values taken out. A failed Effect span's parents fail with the same message, so they join the child's group.

A group is reported to `ERROR_WEBHOOK_URL` (a deployment secret) a minute after it first shows up, when the rest of its trace has reached the files, and again when it fails after it was marked fixed. It sends at most one report every 10 seconds. A report is a JSON object: the group (`fingerprint`, `service`, `kind`, `name`, `type`, `message`, `count`, `firstSeen`, `lastSeen`, `status`, `regression`), `latest` (the latest occurrence with its attributes and stack trace), and `trace` (the spans and log records of that occurrence's trace, without attributes). `id` is unique per report and is also its `idempotency-key` header.

The API, from an orb (it listens on localhost only, so it goes through `amp boxes exec`):

```sh
q() { amp boxes exec raygen/toolbox --deployment otel -- curl -s "$@"; }
q localhost:14318/errors                    # open groups; ?status=fixed, ignored or all
q localhost:14318/errors/FINGERPRINT        # one group with its latest 10 occurrences
q localhost:14318/traces/TRACE_ID           # every span and log record of a trace, from the files
q -X POST localhost:14318/errors/FINGERPRINT/fixed -d '{"note":"fixed in <commit>"}'
q -X POST localhost:14318/errors/FINGERPRINT/ignore -d '{"note":"why it is expected"}'
q -X POST localhost:14318/errors/FINGERPRINT/reopen
```

Mark a group fixed once its fix is deployed, so a recurrence is reported as a regression. Mark it ignored when it is expected, such as a Slack call that is meant to fail; an ignored group is counted but never reported again.
