# Intern HR

## Checks

- Run `pnpm run ci` before every commit and push, and fix everything it reports. Do not push a change that fails it locally. It runs the same checks as GitHub Actions (`.github/workflows/ci.yml`) on every project (the front desk in `src/`, the wall in `web/`, the dashboard site in `sprite/openui/`, and the telemetry page in `observe/`): Biome, oxlint, shellcheck, `tsc`, `svelte-check`, and both builds.
- Run `pnpm run bootstrap` once first; it installs every project. (`pnpm ci` and `pnpm setup` are pnpm's own commands, so use `pnpm run`.)
- Every push to `main` deploys to production: Fly's GitHub integration (the `Fly.io` check on the commit) builds and deploys it, so there is no `fly deploy` step. Pushing to `main` is shipping.
- You may ship without human review or permission, especially small changes: once `pnpm run ci` passes, commit and push to `main` yourself instead of asking first.
- CI also builds the Docker image Fly deploys. If you change the `Dockerfile` and have Docker, run `docker build .` too.
- Run `pnpm format` to fix Biome's formatting and import order.
- Do not turn off a lint rule, raise a limit, or add an ignore comment to make CI pass. Fix the code. Change `biome.json` or `.oxlintrc.json` only when that is the task.

## Telemetry

- `src/telemetry.ts` starts OpenTelemetry for the front desk: traces, metrics and logs over OTLP/HTTP. It sends to `OTEL_EXPORTER_OTLP_ENDPOINT` with `OTEL_EXPORTER_OTLP_HEADERS`, or to Axiom when `AXIOM_TOKEN` is set (`AXIOM_DATASET`, `AXIOM_METRICS_DATASET`, `AXIOM_LOGS_DATASET`). With neither it does nothing.
- Upstream's front desk sends to the collector in `collector/`, an Amp Box deployment, which passes everything to observe (`observe/`): SQLite, a page at https://observe--raygen.onamp.dev, and the error groups it reports to the Amp thread that fixes them. To look at traces, logs, metrics or errors, use `q` from `observe/AGENTS.md`; it replaces Axiom.
- The automatic instrumentation makes spans for HTTP, fetch, DNS and the other Node modules, and metrics for the event loop, the heap and the machine. Every Effect log also leaves as a log record in the span it was written in, so `Effect.logError` with its cause is how an error reaches the collector. The code makes spans for Slack calls, model calls, Claude calls, every intern tool call and every `Effect.fn`.
- Use `Effect.fn("Name")`, `withSpan` or `traced` for new work, and `count` or `observe` for new numbers. Do not add a SIGTERM handler: `main.ts` stops the SDK as the last finalizer, after the drain.

## Testing on desks

- The desks (`intern-desk-N` Sprites) are production. Before you run anything on one, take it out of order with the `intern-front-desk` MCP server's `mark_desk_out_of_order` tool, so HR assigns no intern there while you test, and put it back with `return_desk_to_service` as soon as you are done. Only one desk can be out of order at a time, so test on a single desk. That server is the front desk's `/mcp` endpoint (`src/mcp.ts`), authenticated with the `MCP_TOKEN` Fly secret; it also runs commands on the front desk and on Sprites, queries the production databases, and calls the Sprites and Slack APIs.

## Self-hosters

- Other people run this code unchanged from forks, on their own Slack, Fly and Sprites accounts, and a workflow deploys every push to `main` to them too (`SELFHOST.md`, `.github/workflows/selfhost.yml`). Their forks stay conflict-free only because they never edit a tracked file.
- So a new setting is an environment variable in `src/config.ts` with a default that works for everyone. Never put one person, Slack workspace, account ID or domain in what the front desk runs or tells an intern (`src/`), where a fork would need another value. The front page (`web/src/Home.svelte`) is this project's own and names it on every instance; the mail and sites Workers and the `semoji` command in `sprite/provision.sh` still name upstream's and are off or harmless elsewhere. A new required setting breaks every fork at its next update: make it optional, or the feature off without it.
- When setup or settings change, update `SELFHOST.md` in the same commit.

## Finishing a thread

- When a small task is done, archive its Amp thread yourself (`update_thread` with `archived: true`) once its last push has every check green on the commit, including the `Fly.io` deploy. Small means a fix, a tweak, or a docs or config change: a commit or two that nobody needs to come back to.
- Do not archive a thread that built a big feature, has unpushed or failing work, or ends asking a question; leave those for review.

## File size

- oxlint fails any file over 800 lines of code (blank lines and comments do not count). When a change takes a file near that limit, split it along a real boundary first, such as one service, one feature, or the prompt text, instead of trimming lines.
- `src/hr.ts` holds HR's service: message routing and the shift loop. Its parts live next to it: prompts and briefs in `briefs.ts`, hiring, rehiring and hire_teammate in `hiring.ts`, a new intern's persona and badge in `onboarding.ts`, the end of a shift in `firing.ts`, desks in `desks.ts`, the team board and roster in `team.ts`, the waitlist in `waitlist.ts`, the message and unsend tools in `elsewhere.ts`, quick replies in `quick-reply.ts`, bug reports in `bug-report.ts`, and the shift clock in `shift-clock.ts`. `src/office.ts` runs the interns' agent loops on their Sprites; the tools only interns have are in `src/tools.ts`. Put new code in the file that owns that part.
