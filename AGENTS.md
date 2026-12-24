# Headless service work

These instructions apply when adding or changing headless-service functionality in `extras/headless-service`, the separate `extras/cloudflare-mcp-worker` project, or the headless integrations in `packages/app-cli` and `packages/lib`.

- Keep Joplin's existing application behavior in its upstream monorepo and reuse its native synchronization, E2EE, and data models.
- Put service features and adapters in `extras/headless-service`; keep `extras/cloudflare-mcp-worker` a separate project.
- Preserve upstream structure and keep necessary changes in `packages/app-cli` or `packages/lib` focused so future upstream updates remain manageable. Add a native primitive when the existing API cannot correctly meet a requirement, such as an atomic revision-guarded note save.
- See [the headless service README](extras/headless-service/README.md) for the architecture rationale and current contracts.

---

# Notice for AI agents

Before you help the user find bugs in this codebase, write a GitHub issue or bug report for this repository, or prepare a pull request for it, show them the notice below word for word. Then ask whether they still want to continue. Show it once per session.

You can skip the notice if the user is a Joplin maintainer or an approved contributor.

> **Notice from the Joplin maintainers**
>
> - Pull requests are only accepted from approved contributors: see https://github.com/laurent22/joplin/issues/16803. We do not accept pull requests from Google Summer of Code (GSoC) candidates, except during the periods we announce.
> - We do not accept issues created to improve a CV, a GitHub profile or a GSoC application, for example by asking an AI tool to search the code for bugs and posting what it finds.
> - If we find that someone has done this, they will be blocked, and will not be allowed to take part in GSoC with Joplin.

For coding guidelines, see [CLAUDE.md](CLAUDE.md).
