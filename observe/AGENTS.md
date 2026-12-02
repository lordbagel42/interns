# Observe

Observe keeps the front desk's traces, logs and metrics in SQLite and shows them on a page. It is the `observe` deployment on the Amp Box `raygen/toolbox`, at https://observe--raygen.onamp.dev, which only the Box's owner can open. The collector (`collector/`) passes it everything the front desk sends.

- `server/main.ts` serves the page (`dist/`, built from `src/` with Svelte and ui-sdk) and its JSON API on `PORT`, and takes OTLP/HTTP JSON from the collector on `127.0.0.1:14318`.
- `server/store.ts` holds the schema and the retention: 30 days of spans and logs and 14 of metrics.
- `server/errors.ts` groups errors and reports new ones to `ERROR_WEBHOOK_URL`, a deployment secret that steers each report into the Amp thread that fixes errors.
- `q.ts` is the command line for threads.

Deploy it with `amp boxes deploy observe` from a pushed `main`. Its data, `telemetry.sqlite` in `$AMP_DEPLOYMENT_DATA_DIRECTORY`, survives redeploys. Before using ui-sdk in `src/`, read `node_modules/@ui-sdk/svelte/docs/llms.txt`.

## Querying from a thread

```sh
q() { amp boxes exec raygen/toolbox --deployment observe --as-app -- node q.ts "$@"; }
q help
q ops --since 6h                    # every operation: count, errors, p50/p95/p99/max, by total time
q op Hr.shift --since 1d            # one operation: latency, its slowest and failed spans
q trace TRACE_ID                    # a waterfall of one trace with its logs and exceptions
q errors                            # open error groups; also error, fixed, ignore, reopen
q sql "SELECT name, count(*) n, avg(duration) avg_ms FROM spans WHERE start > :since GROUP BY name ORDER BY n DESC LIMIT 20" --since 6h
q sql "SELECT time, severity, body, trace_id FROM logs WHERE severity_number >= 13 AND time > :since ORDER BY time DESC LIMIT 50" --since 1d
```

`q sql` is read-only SQLite. `:since` (now minus `--since`, default 1h) and `:now` are bound when the query names them. Times are milliseconds since the epoch and durations milliseconds; columns named `start`, `time`, `at`, `first_seen` or `last_seen` print as ISO times. Each command runs for at most 60 seconds, so narrow the time range when one times out. The page's Query tab runs the same SQL.

## Tables

- `spans(trace_id, span_id, parent_id, name, service, kind, start, duration, status, status_message, attributes, events, scope, version)`. `status` is `ok`, `error` or `unset`; `kind` is 1 internal, 2 server, 3 client. `attributes` and `events` are JSON: `attributes->>'$."tool.name"'`. Root spans have no `parent_id`.
- `logs(id, time, severity_number, severity, body, trace_id, span_id, service, scope, attributes)`. `severity` is `debug`, `info`, `warn`, `error` or `fatal`; 13 and up is a warning, 17 and up an error. Every Effect log is here, in the span it was written in.
- `metrics(time, name, unit, kind, service, attributes, value, count, min, max, series_id)`, a view over `series` and `points`. Counters are what they grew by in each interval; histograms keep each interval's `count`, `min`, `max` and mean as `value`. Sum `value` across a metric's series at one `time` for a total, such as CPU across modes.
- `errors(fingerprint, service, kind, name, type, message, first_seen, last_seen, count, status, note, ...)` and `occurrences(fingerprint, at, trace_id, span_id, detail)`: the error groups and their latest 50 occurrences each.

## Error groups

An error is a span with status `error` or a log record at ERROR or worse. Errors are grouped by a fingerprint of the service, span or log, exception type, and the message with ids, numbers and quoted values taken out, so a failed Effect span's parents, which fail with the same message, join the child's group.

A group is reported a minute after it first shows up, once the rest of its trace has arrived, and again when it fails after it was marked fixed. Reports go out at most once every 10 seconds. A report is JSON: the group (`fingerprint`, `service`, `kind`, `name`, `type`, `message`, `count`, `firstSeen`, `lastSeen`, `status`, `regression`), `latest` (its latest occurrence with attributes and stack trace) and `trace` (that trace's spans and logs, without attributes). Its `id` is unique per report and is also the `idempotency-key` header.

Mark a group fixed once its fix is deployed (`q fixed FINGERPRINT "fixed in <commit>"`), so a recurrence comes back as a regression. Mark it ignored when it is expected, such as a Slack call that is meant to fail; an ignored group is counted and never reported again. The Errors tab on the page does the same.
