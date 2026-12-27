---
name: github-issues
description: "Create, search, update, label, milestone, link, and close GitHub issues in this repository. Use for every piece of work in this repo (mandatory AGENTS.md rule: no issue, no work), bug reports, feature requests, tasks, triage, duplicate checks, sub-issues, issue status, naming, labels, milestones, and evidence-backed closure. Works with OpenCode GitHub MCP tools, the authenticated gh CLI, or the GitHub REST API."
---

# GitHub Issues

Manage GitHub issues in the current repository. **This skill is mandatory with
the top-level rule in `AGENTS.md`: no issue, no work.** Search first, create or
reuse an issue, attach the required type, labels, and milestone, link the work
in the PR description, and close with evidence.

Adapted from the MIT-licensed official GitHub skill
[`github/awesome-copilot` -> `skills/github-issues`](https://github.com/github/awesome-copilot/tree/main/skills/github-issues)
(commit `72b50b3a8e3730d0d4f715cb8202740894414f74`). See `ATTRIBUTION.md` and
`LICENSE` in this folder. Upstream reference files are vendored in
`references/`; they use `gh api` examples that map directly to GitHub.

Resolve the repository slug first with:

```bash
REPO="$(gh repo view --json nameWithOwner -q .nameWithOwner)"
```

## Mandatory first step (before editing any file)

1. **Search** open and closed issues for an existing thread. If search is slow
   or stale, list repository issues directly as well.
2. **Create or reuse one issue per outcome** using the repository forms in
   `.github/ISSUE_TEMPLATE/` (Feature, Bug, Task/Chore; blank issues are
   disabled in the GitHub UI).
3. **Apply required metadata:**
   - GitHub issue type: `Bug`, `Feature`, or `Task`;
   - orthogonal labels from the policy below (`type/*`, 1-2 `area/*`,
     optional `status/*`, optional `priority/*` or `severity:*`, minimal
     context labels; 8 labels maximum);
   - one milestone (open milestone that matches the shippable outcome).
4. **Link the work:** branch `type/issue-<n>-<description>`, PR description
   with `Refs #<n>` or `Closes #<n>`, and the PR must pass `Issue & label gate`.
5. **Close with evidence:** commit/PR/deployment reference, tests and checks
   run, browser/live verification when applicable, and residual risk. Never
   close with only "done".

Full repository contract: `AGENTS.md` and `docs/GITHUB_ISSUES_WORKFLOW.md`.

## Tooling

- **`gh` CLI** is the default tool: use `--repo "$REPO"` or run inside the
  repository checkout.
- **GitHub MCP** may also be available in OpenCode under the `github`
  namespace. Either is fine; never print or paste tokens.
- **REST** works through `gh api` or PowerShell with `$env:GITHUB_TOKEN` if
  needed.

### MCP tools (when available)

| Tool                       | Purpose                                                                  |
| -------------------------- | ------------------------------------------------------------------------ |
| `github.search_issues`     | Search with GitHub query syntax (`repo:$REPO is:issue ...`)              |
| `github.list_issues`       | List/filter repository issues by state, labels, date                     |
| `github.issue_read`        | Read issue details, comments, sub-issues, labels                         |
| `github.issue_write`       | Create/update an issue (title, body, type, labels, assignees, milestone) |
| `github.add_issue_comment` | Comment on an issue                                                      |
| `github.sub_issue_write`   | Add, remove, or reprioritize sub-issues                                  |
| `github.list_issue_types`  | Discover enabled issue types (`Task`, `Bug`, `Feature`)                  |

### `gh` CLI examples

```bash
# 0. Resolve the repository
REPO="$(gh repo view --json nameWithOwner -q .nameWithOwner)"

# 1. Search open and closed issues first
gh issue list --repo "$REPO" --state all --search "login"
gh issue list --repo "$REPO" --state all --limit 50

# 2. Discover labels, milestones, and issue types
gh api "repos/$REPO/labels" --paginate --jq '.[].name'
gh api "repos/$REPO/milestones?state=open&per_page=100" --jq '.[] | "#\(.number) \(.title)"'
gh api "repos/$REPO/issue-types" --jq '.[].name'

# 3. Create a tracked issue (type, labels, milestone, assignee)
gh issue create --repo "$REPO" \
  --title "[Feature] Add OAuth login for workspace members" \
  --body-file path/to/issue-body.md \
  --type Feature \
  --label type/feature --label area/api --label area/ui \
  --label priority/high --label status/in-progress \
  --milestone "Workspace Authentication" \
  --assignee "@me"

# 4. Update labels/milestone/type after triage
gh issue edit 12 --repo "$REPO" \
  --add-label area/ui --milestone "Workspace Authentication"
gh api "repos/$REPO/issues/12" -X PATCH -f type=Feature
```

Use `--body-file` with a UTF-8 file for long bodies (PowerShell here-strings
can be used, but writing a temp `.md` file avoids shell quoting issues).

## Naming and body structure

- **Title:** `[Type] Imperative outcome`, 72 characters or fewer - for example
  `[Feature] Add OAuth login for workspace members`,
  `[Bug] Fix login form losing input on retry`,
  `[Chore] Add contributor workflow templates and GitHub skills`.
  The bracketed prefix keeps lists scannable; the GitHub issue type remains
  canonical.
- **Body:** use the templates in `references/templates.md` and the repo issue
  forms. Required sections: Summary/Problem, Scope or proposed solution,
  checkable Acceptance criteria, and Related issues. Add verification evidence
  once implementation exists.
- **One issue = one outcome.** Split large work into sub-issues (see
  `references/sub-issues.md`) and track blocked-by/blocking dependencies
  honestly. Never combine unrelated fixes.
- **Never include secrets**, API keys, tokens, `.env` contents, cookies, or
  personal data. Redact logs and screenshots.

## Label and milestone policy

Check live labels before choosing one. Prefer existing labels; creating a new
label requires documenting in the issue/PR why near-match labels are
insufficient, its recurring scope, namespace orthogonality, description, and
namespace-consistent hex color. Never create vague, duplicate, or single-use
labels; never rename/delete labels without owner approval.

Required orthogonal facets (target 3-6 labels, hard max 8):

| Facet              | Rule                                                                | Examples                                                           |
| ------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------ |
| What it is         | Exactly one `type/*` (legacy `bug`/`enhancement` only as fallback)  | `type/feature`, `type/bug`, `type/perf`, `type/chore`, `type/docs` |
| Where it lives     | 1-2 `area/*`                                                        | `area/api`, `area/ui`, `area/data`, `area/workflow`                |
| Where it is        | 0-1 `status/*`                                                      | `status/in-progress`, `status/in-review`, `status/verified`        |
| Urgency / severity | 0-1 combined `priority/*` or `severity:*`                           | `priority/high`, `severity:critical`                               |
| Extra context      | Only what is needed (`platform/*`, `provider/*`, `ci/*`, `needs:*`) | `ci/actions`, `needs:verification`                                 |

Avoid contradictory pairs (`status/done` + `status/in-progress`,
`type/bug` + `type/feature`) and mega-labels. Milestones are required on every
tracked issue and PR; use the milestone number in REST (`milestone: 3`), not
the title. Generic labels can be seeded with `node scripts/sync-labels.mjs`.

## Linking work, PR gate, and closure

- **Branch naming:** use the `conventional-branch` skill:
  `<type>/issue-<n>-<short-kebab-description>` (for example
  `feature/issue-12-add-oauth-login`).
- **Commit messages:** use the `commit-message-storyteller` skill - Conventional
  Commits subject plus a why-focused body and `Refs #<n>` / `Closes #<n>` footer.
- **PR description:** put the issue reference in the PR body, not only in the
  title/commits: `Closes #<n>` for complete work, `Refs #<n>` while in progress.
  Same-repository links only; cross-repo references do not pass the gate.
- **Gate:** `.github/workflows/issue-label-gate.yml` runs the required `Issue &
label gate` check using `.github/scripts/validate-pr-governance.mjs`. It
  validates:
  - at least one linked open issue in this repository (not a PR);
  - an issue type on the linked issue;
  - a milestone on the linked issue or PR;
  - exactly one `type/*` label, 1-2 `area/*`, at most one `status/*`, at most
    one `priority/*`/`severity:*`, and at most 8 labels total.
    Draft PRs are skipped until marked ready for review.
- **No direct pushes to `main`.** Use a branch and PR. Do not weaken or bypass
  the gate or ruleset.
- **Close only with evidence** (comment or closure note):
  - what changed and why;
  - commit / PR / deployment reference;
  - exact tests/checks run and their results;
  - browser/API/live verification when applicable;
  - remaining risk and follow-up issues.

For `not_planned` closures, set `state_reason = 'not_planned'` and link the
duplicate/canonical issue in a comment.

## Extended references (vendored from upstream)

These files document GitHub API capabilities in depth and use `gh api`
examples that work in any repository:

| Capability                         | Reference                    |
| ---------------------------------- | ---------------------------- |
| Issue body templates               | `references/templates.md`    |
| Labels                             | `references/labels.md`       |
| Milestones                         | `references/milestones.md`   |
| Sub-issues and parent issues       | `references/sub-issues.md`   |
| Dependencies (blocked-by/blocking) | `references/dependencies.md` |
| Advanced search                    | `references/search.md`       |
| Issue types                        | `references/issue-types.md`  |
| Projects V2                        | `references/projects.md`     |
| Issue fields (preview)             | `references/issue-fields.md` |
| Images in issues                   | `references/images.md`       |

Workflow and citations: `docs/GITHUB_ISSUES_WORKFLOW.md`.
