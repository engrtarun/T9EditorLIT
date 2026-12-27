# Attribution - `github-issues`

This skill is adapted from the MIT-licensed official GitHub skill:

- **Upstream repository:** https://github.com/github/awesome-copilot
- **Upstream path:** `skills/github-issues`
- **Upstream commit:** `72b50b3a8e3730d0d4f715cb8202740894414f74`
- **License:** MIT (see `LICENSE` in this folder)

## Changes for this workflow kit

- Documented the repository's mandatory **no issue, no work** rule from `AGENTS.md`.
- Replaced generic MCP-only/tooling notes with repository-neutral workflow
  examples using the authenticated `gh` CLI, GitHub MCP, and REST where
  appropriate.
- Adapted naming conventions (`[Type] Imperative outcome`), orthogonal facet
  labels, required milestones and issue types, and the PR gate/closure contract.
- Linked the companion repo-local skills `commit-message-storyteller` and
  `conventional-branch`.

The vendored files under `references/` are copied from upstream to preserve the
extended GitHub API documentation.
