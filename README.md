# Disposable Interns

Say "hey intern" in Slack. A fresh AI intern gets its own Linux computer, does the one job, reports in the thread, and gets fired.

See it at [interns.raygen.dev](https://interns.raygen.dev): a demo video, and the [Wall of Former Interns](https://interns.raygen.dev/wall).

## How it works

- **Intern HR** is the Slack bot. It reads the request, invents an intern (a name, a quirk, a badge) and hires them. This repository is HR's front desk: one Node server.
- **Each intern works on a [Fly.io Sprite](https://sprites.dev)**, a sandboxed Linux computer with a shell, a browser, Postgres and the usual toolchains. Nothing runs on your machine.
- **The model is served by [Fireworks AI](https://fireworks.ai)**, fast enough that you can watch a shift on the intern's live transcript page.
- **Interns hold no keys.** GitHub goes through a [Sprites connector](https://docs.sprites.dev/concepts/connectors) as an account that owns nothing, so an intern can only push to a shared fork and every change reaches you as a pull request. Web search uses a Firecrawl connector, and mail and permanent pages use Custom API connectors. Slack goes through HR.
- **A shift lasts at most 15 minutes.** Then the intern hands in and is fired. Rehiring them in the thread starts another shift on the same computer, and the Wall counts every shift. Their last words go on the Wall.

## Run your own

Fork this repository and give your coding agent this prompt:

```text
Read https://raw.githubusercontent.com/lordbagel42/interns/main/SELFHOST.md and set up my own Disposable Interns with me. Follow it step by step, and stop to ask me whenever it says I have to do something.
```

[SELFHOST.md](SELFHOST.md) is the whole guide. You need a Slack workspace, a Fly.io account, a Fireworks AI key and a spare GitHub account for the interns. Every setting is an environment variable, so your fork stays identical to this repository, and a workflow in it pulls in each update and deploys it.

When setup goes wrong, your agent shows you a report and, when you agree, opens a public [issue](https://github.com/lordbagel42/interns/issues) here from your GitHub account. An Amp agent picks up every new issue and answers on it.

## Work on it

```sh
pnpm run bootstrap   # installs every project
pnpm run ci          # the checks GitHub Actions runs
```

The front desk is in `src/`, the web app (front page, Wall, transcripts) in `web/`, and what goes on each desk in `sprite/`. [AGENTS.md](AGENTS.md) has the rules for changes.

## License

[MIT](LICENSE).
