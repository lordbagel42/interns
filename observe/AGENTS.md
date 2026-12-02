# Observe

OpenObserve holds the front desk's traces, metrics and logs for 30 days. It is the `observe` deployment on the Amp Box `raygen/toolbox`, on port 3002, and its web UI is at https://observe--raygen.onamp.dev. That URL is private to the Box's owner, and after the Amp sign-in it asks for OpenObserve's root user: `ZO_ROOT_USER_EMAIL` and `ZO_ROOT_USER_PASSWORD`, which are Box secrets that every deployment on the Box gets. The collector (`collector/`) sends it everything it receives.

Deploy it with `amp boxes deploy observe` from a pushed `main`. Its data is in `$AMP_DEPLOYMENT_DATA_DIRECTORY` and survives redeploys.

## Querying from a thread

`q.ts` is the command line. Run it in the deployment, where it has the credentials:

```sh
q() { amp boxes exec raygen/toolbox --deployment observe --as-app -- node q.ts "$@"; }
q help
q traces "SELECT operation_name, count(*) AS n, avg(duration)/1000 AS avg_ms, max(duration)/1000 AS max_ms FROM default GROUP BY operation_name ORDER BY n DESC LIMIT 30"
q traces "SELECT * FROM default WHERE span_status = 'ERROR' ORDER BY start_time DESC LIMIT 20" --since 6h
q logs "SELECT _timestamp, severity, body, trace_id FROM default WHERE severity_number >= 13 ORDER BY _timestamp DESC LIMIT 50" --since 1d
q metrics 'SELECT _timestamp, value FROM "nodejs_eventloop_utilization" ORDER BY _timestamp DESC LIMIT 30'
q trace TRACE_ID         # a waterfall of one trace with its logs
q streams metrics        # every metric stream
q schema traces          # the columns of the spans
q errors                 # the error desk's open groups; also error, fixed, ignore, reopen
```

- Queries are OpenObserve SQL over a time range: `--since` (default 1h; `30m`, `6h`, `7d`) and `--until`. Spans and logs are in the stream `default`; each metric is its own stream, quoted.
- Attribute names have `.` turned into `_`: `tool.name` is `tool_name`, `llm.model` is `llm_model`, `service.name` is `service_name`. `duration` is in microseconds, `start_time` in nanoseconds, `_timestamp` in microseconds (printed as ISO time).
- Rows print as one JSON object per line, without the resource columns that repeat on every row (`--all` keeps them, `--raw` prints OpenObserve's whole answer). Always `ORDER BY` and `LIMIT`, or aggregate with `GROUP BY`.
- A command runs for at most 60 seconds; narrow `--since` when one times out.
- An Effect log carries the span it was written in: `q trace` on its `trace_id` shows it in place.
