# Contributing

Thanks for helping improve this project! Every contribution — code, docs,
tests, workflow, or a one-line fix — follows the same issue-first workflow.

## Quick start

1. **Find or open an issue first.**
   Search open and closed issues in the repository before starting
   (`gh issue list --repo <owner>/<repo> --state all --search "<topic>"`).
   If none matches, open one using the Feature, Bug, or Task/Chore form.
   Blank issues are disabled. A maintainer will triage the issue type, labels,
   milestone, and priority; the issue must have a GitHub issue type and a
   milestone before implementation starts.
2. **Read the workflow contract:**
   [`docs/GITHUB_ISSUES_WORKFLOW.md`](docs/GITHUB_ISSUES_WORKFLOW.md).
   Coding agents should start with [`AGENTS.md`](AGENTS.md) and the
   repo-local skills in [`.opencode/skill/`](.opencode/skill/README.md).
3. **Create a branch** using the Conventional Branch convention with the issue
   number:
   ```bash
   git checkout main
   git pull origin main
   git checkout -b feature/issue-<n>-short-description
   ```
   Use `feature/`, `bugfix/`, `chore/`, or `hotfix/` as appropriate.
4. **Set up and run locally** using the project README and its standard
   package scripts.
5. **Make a focused change** that solves only the linked issue. Do not include
   unrelated work-in-progress files.
6. **Verify your change** with the project's standard checks — for example
   focused tests, the full test suite, typecheck, lint, and build for
   build-affecting changes. For UI changes, check in a browser and include a
   clear verification note in the PR.
7. **Commit with storytelling:** use Conventional Commits and explain **why**
   in the body, then reference the issue:
   ```text
   fix(auth): prevent token refresh loop on expired sessions

   Expired sessions could start a second refresh while the first was still
   running, leaving the client stuck in a retry loop. Stop the second refresh
   early and return a clean re-auth response instead.

   Refs #13
   ```
8. **Open a pull request** using the PR template. Put `Closes #<n>` or
   `Refs #<n>` in the **description**, add valid labels (3–6 orthogonal
   facets, maximum 8), and assign the milestone if it is not already on the
   linked issue. Wait for the required **Issue & label gate** check to pass.
9. **Close issues with evidence.** Include the PR/commit/deployment reference,
   checks run, live/browser verification when relevant, and remaining risk.

## Labels, milestones, and issue types

- Issue types: `Bug`, `Feature`, or `Task`.
- Required label facets: exactly one `type/*`, 1–2 `area/*`, optional one
  `status/*`, optional one `priority/*` or `severity:*`, and minimal context
  labels (`needs:verification`, `ci/actions`, etc.); 8 labels maximum.
- Check the live label list before proposing a new one:
  `gh api repos/<owner>/<repo>/labels --paginate`. New labels require a
  documented reason (see the workflow guide).
- Every issue and PR belongs to a milestone naming a shippable outcome.

## Repo-local skills for agents

The repository ships MIT-licensed skills adapted/vendored from
[`github/awesome-copilot`](https://github.com/github/awesome-copilot):

- [`.opencode/skill/github-issues`](.opencode/skill/github-issues/SKILL.md) —
  issue search, creation, triage, labels, milestones, closure.
- [`.opencode/skill/commit-message-storyteller`](.opencode/skill/commit-message-storyteller/SKILL.md) —
  Conventional Commit and PR narratives.
- [`.opencode/skill/conventional-branch`](.opencode/skill/conventional-branch/SKILL.md) —
  branch naming.

See [`AGENTS.md`](AGENTS.md) and [`.opencode/skill/README.md`](.opencode/skill/README.md)
for how agents must pair them with the issue-first rule.

## Translations

The README ships in 23 languages. If you add or edit a translation, follow
[`docs/TRANSLATIONS.md`](docs/TRANSLATIONS.md): `config/languages.json` is the
single source of truth for the language bar, and the `README multi-language
lint` workflow validates every README on each PR.

## Security and hygiene

- Never paste API keys, tokens, cookies, `.env` values, or private user data
  into issues, PRs, commits, logs, or screenshots.
- Do not weaken or bypass the PR governance gate, branch ruleset, or issue
  requirement.
- Leave unrelated dirty files and generated artifacts untouched.

Questions about the workflow? Open a Task/Chore issue or ask in an existing
related issue.
