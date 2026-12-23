# Attribution — github-issues skill

Source: **GitHub `awesome-copilot`** repository, skill
[`github-issues`](https://github.com/github/awesome-copilot/tree/main/skills/github-issues).

- Repository: `github/awesome-copilot`
- Path: `skills/github-issues`
- Commit used: `d277f399dbe9130f592e58830b1a6c2f99b2802b` (2026-10-07)
- License: MIT (see `LICENSE` in this folder)

## Local changes

- Rewrote `SKILL.md` for this repository's mandatory workflow (`AGENTS.md`
  §17): issue type + area/priority labels + milestone, evidence-backed close,
  and the deploy work-order issue reference.
- Replaced `gh api` instructions with OpenCode GitHub MCP tools and PowerShell
  REST because `gh` CLI is not installed on this machine.
- Vendored the upstream `references/` files for deeper API details
  (Prettier-formatted to satisfy this repo's lint; content unchanged). Their
  examples still use `gh api` and must be translated to MCP/REST.
- Added `docs/GITHUB_ISSUES_WORKFLOW.md` and issue forms in
  `.github/ISSUE_TEMPLATE/` (repository-authored, not upstream).
