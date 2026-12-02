# Collector

The OpenTelemetry Collector that the front desk sends its traces, metrics and logs to, over OTLP/HTTP. It runs as the `otel` deployment on the Amp Box `raygen/toolbox` (https://otel--raygen.onamp.dev) and deploys with `amp boxes deploy collector` from a pushed `main`. Pushing alone does not deploy it.

- `config.yaml` takes OTLP over HTTP on the deployment's `PORT`, with the token in the `OTEL_TOKEN` deployment secret (`Authorization: Bearer <token>`), turns counters and histograms into per-interval values, and passes everything to observe (`observe/`) on `127.0.0.1:14318`. Observe stores it, shows it and reports new errors; read `observe/AGENTS.md` to query it.
- The front desk sends here when its Fly secrets set `OTEL_EXPORTER_OTLP_ENDPOINT` to the deployment URL and `OTEL_EXPORTER_OTLP_HEADERS` to `Authorization=Bearer <token>`.
- The collector keeps nothing. While observe is down it retries for a few minutes, then drops what it holds.
