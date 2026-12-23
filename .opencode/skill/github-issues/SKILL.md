---
name: github-issues
description: "Create, search, update, label, milestone, link, and close GitHub issues in engrtarun/T9EditorLIT. Use for every piece of work in this repo (mandatory AGENTS.md §17: no issue, no work), bug reports, feature requests, tasks, triage, duplicate checks, sub-issues, issue status, and evidence-backed closure. Works with OpenCode GitHub MCP tools or PowerShell REST; gh CLI is not installed."
---

# GitHub Issues (T9EditorLIT)

Manage GitHub issues in `engrtarun/T9EditorLIT` through the OpenCode GitHub MCP
tools or the GitHub REST API. **This skill is mandatory with `AGENTS.md` §17:
no issue, no work.** Search first, create or reuse an issue, attach the required
type/labels/milestone, link the work, and close with evidence.

Adapted from the MIT-licensed official GitHub skill
[`github/awesome-copilot` → `skills/github-issues`](https://github.com/github/awesome-copilot/tree/main/skills/github-issues)
(commit `d277f399dbe9130f592e58830b1a6c2f99b2802b`). See `ATTRIBUTION.md` and
`LICENSE` in this folder. Upstream reference files are vendored in
`references/`; their examples use `gh api`, which is **not installed on this
machine** — use the MCP/REST mappings in this file instead.

## Mandatory first step (before editing any file)

1. **Search** open and closed issues for an existing thread. Search is
   occasionally stale, so list repository issues directly too.
2. **Create or reuse** exactly one issue per outcome using the repo forms in
   `.github/ISSUE_TEMPLATE/` (bug/feature/task; blank issues disabled).
3. **Apply required metadata:** issue type (`Bug`, `Feature`, or `Task`), one
   `area:*` label, one `priority:*` label, and one milestone (currently
   `v0.2.x hardening`, milestone `#1`). Remove `needs-triage` once triaged.
4. **Link the work:** commit/PR `Refs #<n>` / `Closes #<n>`; deploy `-Task`
   includes `Issue #<n>`.
5. **Close with evidence:** commit/build id, checks/tests, installed-app proof
   when applicable, and residual risk. Never close with just "done".

Full repo contract: `AGENTS.md` §17 and `docs/GITHUB_ISSUES_WORKFLOW.md`.

## Running on this machine

- `gh` CLI is **not installed**. Do not plan commands around `gh`.
- **GitHub MCP** is available in OpenCode under the `github` namespace (call
  through `execute` → `tools.github.<tool>`).
- **REST** works from PowerShell using `$env:GITHUB_TOKEN` (never print or
  paste the token). Base URL:
  `https://api.github.com/repos/engrtarun/T9EditorLIT`.

### MCP tools (OpenCode)

| Tool                                                   | Purpose                                                                            |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `github.search_issues`                                 | Search issues with GitHub query syntax (`repo:engrtarun/T9EditorLIT is:issue ...`) |
| `github.list_issues`                                   | List/filter repository issues by state, labels, date, etc.                         |
| `github.issue_read`                                    | Read issue details, comments, sub-issues, labels                                   |
| `github.issue_write`                                   | Create or update an issue (title, body, type, labels, assignees, milestone)        |
| `github.add_issue_comment`                             | Comment on an issue or add a reaction                                              |
| `github.sub_issue_write`                               | Add, remove, or reprioritize sub-issues                                            |
| `github.update_issue_status`                           | Set issue status when the status feature is available                              |
| `github.list_issue_types` / `github.list_issue_fields` | Discover enabled issue types and custom fields                                     |

### PowerShell REST setup

```powershell
$h = @{
  'User-Agent'    = 't9'
  'Authorization' = "Bearer $env:GITHUB_TOKEN"
  'Accept'        = 'application/vnd.github+json'
}
$repo = 'https://api.github.com/repos/engrtarun/T9EditorLIT'
```

Never use `>` to write JSON files (PowerShell writes UTF-16; see
`docs/AGENT_MISTAKES.md` M-002). Send JSON directly in the request body, or use
the `write`/`edit` tools for files.

## Search before create

```js
// OpenCode execute
const found = await tools.github.search_issues({
  query: "repo:engrtarun/T9EditorLIT is:issue browser show",
  per_page: 20,
});
const all = await tools.github.list_issues({
  owner: "engrtarun",
  repo: "T9EditorLIT",
  state: "all",
  per_page: 50,
});
return { found, all };
```

```powershell
$q = [uri]::EscapeDataString('repo:engrtarun/T9EditorLIT is:issue browser show')
(Invoke-RestMethod "https://api.github.com/search/issues?q=$q&per_page=20" -Headers $h).items |
  ForEach-Object { "#$($_.number) [$($_.state)] $($_.title)" }

Invoke-RestMethod "$repo/issues?state=all&per_page=50" -Headers $h |
  ForEach-Object { "#$($_.number) [$($_.state)] $($_.title)" }
```

Reuse an open issue. Reopen a closed issue if the problem returned. Do not open
a duplicate.

## Create an issue

MCP:

```js
await tools.github.issue_write({
  method: "create",
  owner: "engrtarun",
  repo: "T9EditorLIT",
  title: "Add ...",
  body: "## Objective\n...\n\n## Acceptance criteria\n- [ ] ...",
  type: "Task",
  labels: ["area:docs", "priority:medium"],
  milestone: 1,
});
```

REST:

```powershell
$body = @'
## Objective
Add ...

## Acceptance criteria
- [ ] ...
'@

$payload = @{
  title     = 'Add ...'
  body      = $body
  type      = 'Task'          # Bug | Feature | Task
  labels    = @('area:docs', 'priority:medium')
  milestone = 1               # milestone NUMBER, not title
} | ConvertTo-Json -Depth 6

Invoke-RestMethod -Method Post -Uri "$repo/issues" -Headers $h `
  -ContentType 'application/json; charset=utf-8' `
  -Body ([Text.Encoding]::UTF8.GetBytes($payload))
```

Rules:

- Use **issue types** (`Bug`, `Feature`, `Task`) for classification; all three
  are enabled in this repo. Fall back to labels only if a type is unavailable.
- Apply **one** `area:*` label from: `area:app`, `area:daemon`,
  `area:browser`, `area:deploy`, `area:ci`, `area:docs`, `area:skills`.
- Apply **one** `priority:*` label: `priority:high`, `priority:medium`,
  `priority:low`.
- Apply **one** milestone: list them first; use the milestone number in REST.
- Form submissions start with `needs-triage`; remove it after setting type,
  area, priority, and milestone.
- Use templates in `.github/ISSUE_TEMPLATE/` (bug, feature, task). Required
  fields: specific title, problem/objective, scope, acceptance criteria.
- Never include API keys, tokens, `.env` contents, session files, or personal
  data. Redact logs and screenshots.

## Update, label, and comment

Fetch the current issue first so you do not overwrite another agent's changes.

```powershell
$patch = @{
  labels    = @('area:docs', 'priority:medium')
  milestone = 1
} | ConvertTo-Json -Depth 4
Invoke-RestMethod -Method Patch -Uri "$repo/issues/2" -Headers $h `
  -ContentType 'application/json; charset=utf-8' `
  -Body ([Text.Encoding]::UTF8.GetBytes($patch))

$comment = @{ body = 'Verification: npm run lint, npm run check, npm test all pass.' } |
  ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "$repo/issues/2/comments" -Headers $h `
  -ContentType 'application/json; charset=utf-8' `
  -Body ([Text.Encoding]::UTF8.GetBytes($comment))
```

MCP equivalents: `github.issue_write` with `method: 'update'` and
`github.add_issue_comment`.

When blocked, add the `blocked` label and explain the concrete dependency in a
comment. Remove `blocked` when the dependency is cleared. Do not use status
labels (`in-progress`, `done`, `todo`) — use open/closed, issue status, linked
PR state, and milestone/project views.

## Link work and close with evidence

- Commit/PR in progress: `Refs #<n>`. Complete: `Closes #<n>`.
- PR closing keywords only auto-close when the PR targets the **default branch
  (`main`)**. On other branches GitHub ignores them.
- Deploy work order (`sarkariShip.ps1` / `deploy.ps1`) must include
  `Issue #<n>` in `-Task`.
- Before closing, post evidence: what changed, commit/build id, tests/checks
  run, installed-app verification when the desktop app changed, and remaining
  risk/follow-ups.

Manual close (when not using a closing keyword):

```powershell
$close = @{ state = 'closed'; state_reason = 'completed' } | ConvertTo-Json
Invoke-RestMethod -Method Patch -Uri "$repo/issues/2" -Headers $h `
  -ContentType 'application/json; charset=utf-8' `
  -Body ([Text.Encoding]::UTF8.GetBytes($close))
```

For duplicate/wontfix use `state_reason = 'not_planned'`; add the `duplicate`
label and link the canonical issue in the close comment.

## Large work: sub-issues and dependencies

- Break large work into sub-issues instead of one giant checklist. GitHub
  allows up to 100 sub-issues per parent and 8 nested levels.
- Use `github.sub_issue_write` or REST sub-issue endpoints (the numeric issue
  `id` is required, not the issue number; see `references/sub-issues.md`).
- Link related issues in the body/comment (`Related to #123`). Track
  blocked-by/blocking relationships and keep the `blocked` label honest.

## Milestones and labels (REST)

```powershell
# List milestones (state=open or all); use .number in issue payloads
Invoke-RestMethod "$repo/milestones?state=all&per_page=100" -Headers $h |
  ForEach-Object { "#$($_.number) $($_.title) open=$($_.open_issues) closed=$($_.closed_issues)" }

# List labels
Invoke-RestMethod "$repo/labels?per_page=100" -Headers $h |
  ForEach-Object { "$($_.name) #$($_.color) - $($_.description)" }
```

Create labels/milestones only when the workflow needs a new one; colors are
six hex digits without `#`, descriptions are max 100 characters. Do not delete
a label that issues use without explicit approval.

## Common pitfalls

- Skipping search and creating duplicates (also list issues directly if search
  lags).
- Starting work before creating the issue, or opening a post-hoc issue to tick
  a box.
- Vague issues without acceptance criteria, or one issue containing several
  unrelated outcomes.
- Using labels as a status board, or duplicating issue types with
  `bug`/`enhancement` labels.
- Closing without commit/build id, test results, or installed-app proof.
- Pasting secrets/tokens/`.env` into a public issue.
- Using a milestone title where REST expects the milestone number.
- Expecting `Closes #N` on a non-default-branch PR to auto-close.
- Applying a form label that does not exist in the repo (GitHub silently skips
  it).

## Extended references (vendored from upstream)

These files document GitHub API capabilities in depth. They are from the
upstream MIT skill and show `gh api` examples; on this machine translate the
operations to OpenCode GitHub MCP tools or PowerShell REST as shown above.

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
