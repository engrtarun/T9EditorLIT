<!-- BEGIN:issue-first-workflow -->

# Copilot / coding agent instructions

Read [`AGENTS.md`](../AGENTS.md) and
[`docs/GITHUB_ISSUES_WORKFLOW.md`](../docs/GITHUB_ISSUES_WORKFLOW.md) before
doing any work in `engrtarun/T9EditorLIT`.

**No issue, no work.** Before editing any file, creating a branch, committing,
opening a PR, or deploying, search the repository issues and create or reuse a
tracked issue in `engrtarun/T9EditorLIT` with:

- a GitHub issue type (`Bug`, `Feature`, or `Task`);
- orthogonal facet labels (`type/*`, 1-2 `area/*`, optional `status/*`,
  optional `priority/*` or `severity:*`, minimal context labels; max 8);
- a milestone;

Use the repo-local skills in `.opencode/skill/`:

- `github-issues` for issue search, creation, labels, milestones, and closure;
- `conventional-branch` for `type/issue-<n>-<description>` branch names;
- `commit-message-storyteller` for Conventional Commit and PR narratives.

Reference the issue (`Closes #N` / `Refs #N`) in the PR description, apply
labels and a milestone to the PR, and wait for the required **Issue & label
gate** check. Never bypass the gate, push directly to `main`, or weaken the
workflow. Leave unrelated dirty files untouched and never paste secrets.
<!-- END:issue-first-workflow -->
