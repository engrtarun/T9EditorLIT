# GitHub Issues workflow — professional practice and pitfalls

> **TL;DR (Hinglish):** Har kaam ka ek GitHub issue hona chahiye — pehle search
> karo, phir create/reuse karo. Issue type (`Bug` / `Feature` / `Task`), ek area
> label, ek priority label, aur ek milestone do. Kaam ke commit/deploy me
> `Refs #N` / `Closes #N` aur deploy `-Task` me `Issue #N` likho. Evidence ke
> bina issue close mat karo. Secrets kabhi issue me mat paste karo. Rule:
> [`AGENTS.md` §17](../AGENTS.md).

This document records the mandatory workflow for `engrtarun/T9EditorLIT`, the
professional practices behind it, and the mistakes it is designed to prevent.
The workflow is backed by official GitHub documentation (sources at the end)
and by the repository's own rules.

---

## 1. Why this exists

A GitHub issue is the **single source of truth** for a piece of work: what the
problem is, why it matters, who owns which lane, which release/milestone it
belongs to, what acceptance criteria prove it is done, and what evidence was
collected before closing. Commits and chat messages are not a substitute — they
are hard to search, easy to forget, and do not show what is still open.

The repository is shared by several agents working in parallel. Without an
issue, two agents can unknowingly fix the same bug, an unfinished idea can be
lost in a chat, and a deploy can claim "shipped" with no way to audit what was
requested. With an issue, every change is searchable, linkable, and auditable
by the issue number.

The rule is **mandatory and non-negotiable**:

> **No issue, no work.** Do not edit a file, create a commit, or start a deploy
> work order before a GitHub issue exists for the work. This includes docs,
> one-line fixes, chores, skills, CI changes, and emergency deploys.

---

## 2. The repository setup (already in place)

| Piece            | Location                                         | Purpose                                                     |
| ---------------- | ------------------------------------------------ | ----------------------------------------------------------- |
| Mandatory rule   | `AGENTS.md` top callout + §17                    | The contract every agent must follow                        |
| Issue forms      | `.github/ISSUE_TEMPLATE/{bug,feature,task}.yml`  | Structured issues with required fields and issue types      |
| Template chooser | `.github/ISSUE_TEMPLATE/config.yml`              | Disables blank issues and links this guide                  |
| Issue skill      | `.opencode/skill/github-issues/SKILL.md`         | Agent workflow for MCP / REST issue operations              |
| Guard test       | `Clipchamp_Bunny/src/lib/agent-workflow.test.ts` | Fails tests if the rule, forms, or skill silently disappear |
| Deploy protocol  | `docs/AGENT_DEPLOY_PROTOCOL.md` §2 and §8        | Requires `Issue #<n>` in the deploy work order              |

Repository issue types enabled: **`Bug`**, **`Feature`**, **`Task`**.

Repository labels used by this workflow:

| Label             | Color    | When to use                                                                              |
| ----------------- | -------- | ---------------------------------------------------------------------------------------- |
| `needs-triage`    | `EDEDED` | Temporary: new issue that still needs type/area/priority/milestone. Remove after triage. |
| `area:app`        | `4D8DFF` | Desktop UI / frontend (`Clipchamp_Bunny/`)                                               |
| `area:daemon`     | `00A2A2` | Go `t9cloud` daemon and provider integrations                                            |
| `area:browser`    | `8250DF` | In-app browser and tool panels                                                           |
| `area:deploy`     | `D97706` | Deploy pipeline, CI artifacts, installed-app verification                                |
| `area:ci`         | `6E7781` | GitHub Actions and build/release automation                                              |
| `area:docs`       | `0075CA` | Documentation and agent rules                                                            |
| `area:skills`     | `A2EEEF` | Agent skills and the local skill vault                                                   |
| `priority:high`   | `B60205` | Do next; blocks important work or users                                                  |
| `priority:medium` | `FBCA04` | Planned work in the normal queue                                                         |
| `priority:low`    | `0E8A16` | Nice to have; backlog                                                                    |
| `blocked`         | `D93F0B` | Temporary: real dependency or missing external input; explain it in a comment            |

Existing GitHub default labels (`bug`, `enhancement`, `documentation`,
`question`, `good first issue`, `help wanted`, `duplicate`, `invalid`,
`wontfix`, `accessibility`) remain available, but **do not duplicate the issue
type** with `bug`/`enhancement` labels. Use the issue type for classification
and the area/priority labels above for routing.

Milestones:

| Milestone               | Description                                                                  |
| ----------------------- | ---------------------------------------------------------------------------- |
| `v0.2.x hardening` (#1) | Open hardening, workflow, and reliability work before the next patch release |

Create the next release milestone when planning a new release. An issue belongs
to **exactly one** active milestone; do not invent a milestone per issue.

---

## 3. The mandatory workflow (step by step)

### Step 1 — Search before you create

Search both open and closed issues so you reuse an existing thread instead of
opening a duplicate. GitHub search can lag slightly behind new issues, so for a
fresh duplicate also list the repository issues directly.

MCP (inside OpenCode `execute`):

```js
await tools.github.search_issues({
  query: "repo:engrtarun/T9EditorLIT is:issue browser show",
  per_page: 20,
});
await tools.github.list_issues({
  owner: "engrtarun",
  repo: "T9EditorLIT",
  state: "all",
  per_page: 50,
});
```

PowerShell REST (no `gh` CLI needed):

```powershell
$h = @{
  'User-Agent'    = 't9'
  'Authorization' = "Bearer $env:GITHUB_TOKEN"
  'Accept'        = 'application/vnd.github+json'
}
$repo = 'https://api.github.com/repos/engrtarun/T9EditorLIT'

$q = [uri]::EscapeDataString('repo:engrtarun/T9EditorLIT is:issue browser show')
(Invoke-RestMethod "https://api.github.com/search/issues?q=$q&per_page=20" -Headers $h).items |
  ForEach-Object { "#$($_.number) [$($_.state)] $($_.title)" }

Invoke-RestMethod "$repo/issues?state=all&per_page=50" -Headers $h |
  ForEach-Object { "#$($_.number) [$($_.state)] $($_.title)" }
```

- If an open issue already covers the work: **reuse it**. Add a comment with
  new evidence and update labels/milestone if scope changed.
- If a closed issue covers it and the problem is back: **reopen it** with new
  evidence instead of creating a second thread.
- Do not comment on a pull request as a substitute for an issue.

### Step 2 — Create or reuse one issue

Use the matching issue form in the GitHub UI. For agents creating through the
API/MCP, use the same structure as the form (title, body, type, labels,
milestone). Required metadata:

1. **Type:** `Bug`, `Feature`, or `Task`.
2. **Area label:** exactly one of `area:app`, `area:daemon`, `area:browser`,
   `area:deploy`, `area:ci`, `area:docs`, `area:skills`.
3. **Priority label:** exactly one of `priority:high`, `priority:medium`,
   `priority:low`.
4. **Milestone:** `v0.2.x hardening` (or the active release milestone).
5. **Acceptance criteria:** checkable outcomes in the body.
6. **Assignee:** optional; needed when a person/agent explicitly owns it.

MCP write example (OpenCode `execute`):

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

PowerShell REST example (works when MCP is unavailable; never print the token):

```powershell
$body = @'
## Objective
Add ...

## Acceptance criteria
- [ ] ...
- [ ] ...
'@

$payload = @{
  title     = 'Add ...'
  body      = $body
  type      = 'Task'
  labels    = @('area:docs', 'priority:medium')
  milestone = 1
} | ConvertTo-Json -Depth 6

Invoke-RestMethod -Method Post -Uri "$repo/issues" -Headers $h `
  -ContentType 'application/json; charset=utf-8' `
  -Body ([Text.Encoding]::UTF8.GetBytes($payload))
```

Notes:

- The REST `type` field accepts `Bug`, `Feature`, or `Task`.
- `milestone` is the **milestone number**, not its title.
- Issue form `labels` only apply if the label already exists; if a label is
  missing, create it first or add it after creation.
- Never use `>` shell redirection to write JSON in this repository (it writes
  UTF-16 in PowerShell — see `docs/AGENT_MISTAKES.md` M-002). Use the API body
  directly or the write/edit tools.

### Step 3 — Work with the issue linked

- Commit messages: `Refs #<n>` while in progress, `Closes #<n>` when complete.
- Branch/PR: link the issue in the PR body with a closing keyword, and target
  the **default branch (`main`)** for auto-close. Closing keywords are ignored
  on PRs targeting other branches.
- Deploy: put `Issue #<n>` in the `-Task` value of `sarkariShip.ps1` /
  `deploy.ps1`, for example:
  `-Task "Issue #2 - add mandatory GitHub Issues rule and skill"`.
  A work order without an issue reference is invalid.
- Large work: create sub-issues (GitHub supports up to 100 sub-issues per
  parent and up to 8 nested levels) instead of one giant checklist. Related
  issues can be linked in the body/comment; dependants can be tracked with
  sub-issue priority/dependencies and the `blocked` label.
- Update the issue when scope or evidence changes. Comment with build ids,
  command results, screenshots, or links — never secrets.
- If blocked, add `blocked` and explain the exact dependency. Remove the label
  once unblocked. Do not leave a blocked issue pretending to be active.

### Step 4 — Verify and close with evidence

Before closing, post a final comment (or include in the closing commit/PR body):

```text
## Done
- Commit/build: <sha> / ci-<sha>
- What changed: ...
- Checks: npm run lint, npm run check, npm test (results)
- Installed-app evidence (if app changed): build id, build.json mode, doctor result
- Residual risk / follow-ups: none, or link to issue #...
```

Then close by:

- `Closes #<n>` in a commit merged to `main` or in a PR body targeting `main`; or
- manual close through MCP/REST with `state: "closed"` and
  `state_reason: "completed"`.

Use `state_reason: "not_planned"` for wontfix or duplicate. For duplicate, add
the `duplicate` label and link the canonical issue in the close comment.
**Never close with evidence missing** — "done" alone is not evidence.

---

## 4. Professional practices we follow

These come from official GitHub documentation and general issue-tracking
practice (source links in §6):

1. **One issue = one outcome.** Keep issues small and vertical so they can be
   completed and verified independently. Use sub-issues for large epics.
2. **Use native issue types first.** Issue types (`Bug`, `Feature`, `Task`) are
   the canonical classification in GitHub and show in lists, filters, and
   projects. Labels are for routing (area, priority), not duplicate type names.
3. **Separate the dimensions.** Type = what kind of work; labels = area and
   priority; milestone = which delivery/release; state = open/closed or issue
   status (`Backlog`, `Todo`, `In progress`, `In review`, `Done`,
   `Not planned`, `Duplicate`) when available. Do not encode status as labels.
4. **Make issues actionable.** Bugs need reproduction steps, expected vs
   actual, environment/build id, and evidence. Features/tasks need a problem
   statement, scope, and acceptance criteria.
5. **Templates and forms create good habits.** Required fields, default issue
   types, and blank-issue disabling prevent vague one-line tickets from
   entering the tracker. Keep the forms in sync with the workflow.
6. **Search/reuse/reopen before creating.** Duplicate issues split evidence
   and hide the real status. If a closed issue comes back, reopen it.
7. **Link work to the issue.** Commit/PR references (`Refs`, `Closes`) and
   deploy work orders make the issue auditable. Linked PRs can move issue
   status automatically; merging a closing PR into the default branch closes
   the issue.
8. **Triage quickly.** New form submissions start as `needs-triage`. Add type,
   area, priority, milestone, then remove `needs-triage`. Triage duplicate,
   invalid, and not-planned items with a link/reason.
9. **Keep evidence honest.** Post what was actually run and what is installed.
   Do not close a shipping issue before the installed app is verified; use
   build ids and `deploy.ps1 -Doctor` as the proof.
10. **Protect secrets.** Issues are public. Redact API keys, tokens, `.env`
    content, session files, and personal data from bodies, comments, logs, and
    screenshots.

### Recommended triage cadence

- **New issue:** verify form structure, search for duplicate, set type, one
  area label, one priority label, one milestone, assign owner if needed, remove
  `needs-triage`.
- **In flight:** comments carry meaningful updates (blockers, decisions,
  evidence). Add `blocked` only with a concrete reason.
- **Review/verify:** linked PR/commit; tests and installed-app evidence for app
  changes.
- **Done:** close with evidence. **Duplicate:** close as not planned with the
  canonical issue linked. **Stale/wontfix:** close as not planned with reason,
  do not silently delete.

---

## 5. Pitfalls to avoid

| Pitfall                                                 | Why it hurts                                                           | What to do instead                                                             |
| ------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Starting work with no issue                             | Nothing is searchable/auditable; deploy cannot verify intent           | Search and create/reuse the issue **before** editing files                     |
| Opening an issue after shipping just to tick a box      | Hides the real decision trail and violates "no issue, no work"         | Open it first; update it as you work                                           |
| Duplicate issues                                        | Splits comments/evidence and two agents repeat work                    | Search open + closed issues; list issues directly if search lags; reuse/reopen |
| Vague titles / one-line bodies                          | No acceptance criteria, impossible to know when done                   | Use the forms; specific title, scope, and checkable criteria                   |
| Using labels as status board                            | `in-progress`/`done`/`todo` labels go stale and duplicate native state | Use open/closed, issue status, linked PR, milestone/project                    |
| Applying both `bug`/`enhancement` labels and issue type | Redundant classification, confusing filters                            | Use issue type; labels only for area/priority/triage/blocker                   |
| Giant multi-outcome issue                               | Nobody knows what remains; status is meaningless                       | One outcome per issue; use sub-issues for breakdown                            |
| Closing without evidence                                | "Done" hides failed checks or unverified builds                        | Post commit/build id + checks + installed-app proof before close               |
| Ignoring blockers                                       | Issue looks active while nobody can work on it                         | Add `blocked` and explain dependency; remove when cleared                      |
| Pasting secrets into issues                             | Public repo leaks credentials                                          | Redact logs/screenshots; never paste `.env`, tokens, keys, session data        |
| `Closes #N` on a PR to a non-default branch             | GitHub ignores the closing keyword; issue stays open                   | Target `main` or close with evidence manually                                  |
| Missing `type`/area/priority/milestone                  | Issue is invisible in filters and release tracking                     | Set all four before removing `needs-triage`                                    |
| Milestone title used in REST                            | REST expects the milestone number                                      | List milestones and use `.number`                                              |
| Form label missing in repo                              | GitHub silently skips adding the label                                 | Create labels first (already seeded here)                                      |
| Editing issue body blindly                              | Overwrites another agent's/source's fields                             | Fetch current issue first; send only changed fields                            |
| Trusting search alone for duplicates                    | Search index can be briefly stale                                      | Also list repo issues directly before creating                                 |

---

## 6. Research sources (official GitHub Docs)

Checked on 2026-12-23:

- [Quickstart for GitHub Issues](https://docs.github.com/en/issues/tracking-your-work-with-issues/learning-about-issues/quickstart) —
  issues track plan/work, support labels, issue types, milestones, assignees,
  and projects; sub-issues break down work.
- [About issues](https://docs.github.com/en/issues/tracking-your-work-with-issues/learning-about-issues/about-issues) —
  issues track ideas/bugs/tasks; sub-issues add hierarchy; creation is
  available from UI, API, and REST/GraphQL.
- [Managing issue types](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/managing-issue-types) —
  default types are `task`, `bug`, and `feature`; types show on lists and
  support filtering/projects.
- [Adding sub-issues](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/adding-sub-issues) —
  up to 100 sub-issues per parent and 8 nesting levels; parent progress is
  visible in projects.
- [About issue statuses](https://docs.github.com/en/issues/tracking-your-work-with-issues/learning-about-issues/about-issue-statuses) —
  statuses include Backlog, Todo, In progress, In review, Done, Not planned,
  Duplicate; linking a PR can move status automatically.
- [Linking a pull request to an issue](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue) —
  closing keywords (`close`, `closes`, `fix`, `fixes`, `resolve`, ...) link and
  auto-close only when the PR targets the default branch; keywords also work
  in commit messages.
- [Managing labels](https://docs.github.com/en/issues/using-labels-and-milestones-to-track-work/managing-labels) —
  labels classify issues/PRs/discussions and are repository-scoped.
- [About milestones](https://docs.github.com/en/issues/using-labels-and-milestones-to-track-work/about-milestones) —
  milestones group issues/PRs into deliverables and show completion progress.
- [Best practices for Projects](https://docs.github.com/en/issues/planning-and-tracking-with-projects/learning-about-projects/best-practices-for-projects) —
  communicate across issues, break large issues into smaller ones, and use
  metadata intentionally.
- [Configuring issue templates](https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/configuring-issue-templates-for-your-repository) —
  repository issue templates/forms standardize incoming issues.
- [Syntax for issue forms](https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/syntax-for-issue-forms) —
  YAML forms support required fields, default labels, assignees, projects, and
  `type`; forms live in `.github/ISSUE_TEMPLATE/`.

Skill source: [`github/awesome-copilot` — `skills/github-issues`](https://github.com/github/awesome-copilot/tree/main/skills/github-issues) (MIT, commit `d277f399dbe9130f592e58830b1a6c2f99b2802b`), adapted for this repository's OpenCode MCP + PowerShell REST workflow (no `gh` CLI on this machine).
