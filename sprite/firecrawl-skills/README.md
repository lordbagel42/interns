# Firecrawl skills

The core agent skills from [firecrawl/cli](https://github.com/firecrawl/cli/tree/main/skills) at commit 82dbb31 (ISC license), unchanged. Every desk gets them in `/home/sprite/.sprite-shared/skills/` on each reset, beside the Sprites gateway skill.

On a desk, `firecrawl` is a wrapper around the official CLI that sets `FIRECRAWL_API_URL` to the Firecrawl connector on the Sprites API gateway, which adds the credentials. Interns never need `firecrawl login` or `init`.
