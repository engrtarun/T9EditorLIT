# AI Usage Optimization Stack

Deep notes and setup for the token-saving stack from
[OPTIMIZE AI USAGE LIKE WE'RE BROKE](https://youtu.be/rIjwrZO_jbY) by
[saiyam (IIT)](https://saiyameh.bearblog.dev/stack/) (12:32, 2026-12-24).

**Core idea:** most "AI usage" bills come from what the agent reads and writes,
not from the model alone. Cut both ends:

- **Input side** — fewer grep/read loops (CodeGraph), compressed command output
  (RTK), compressed long-session history (billion-context), early compaction.
- **Output side** — terse replies (Caveman), less code written (Ponytail),
  cheaper model for mechanical work.

The video claims 50%+ fewer tokens/API calls when all layers are in place.

## Tool matrix

| Tool                                                              | Layer         | What it does                                                                                                                    | OpenCode integration                                    |
| ----------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| [CodeGraph](https://github.com/colbymchenry/codegraph)            | Code context  | Parses the repo into an AST/symbol graph in local SQLite, exposes it over MCP so one query returns verbatim source + call paths | MCP server + `AGENTS.md` rule                           |
| [RTK](https://github.com/rtk-ai/rtk)                              | Shell output  | Sits between the shell and the agent (Rust binary) and compresses noisy git/test/build output by 60–90%                         | OpenCode plugin (`rtk init -g --opencode`)              |
| [Caveman](https://github.com/JuliusBrussee/caveman)               | Output style  | Terse "smart caveman" replies; code, commands, paths, numbers and errors stay verbatim                                          | OpenCode plugin + skill                                 |
| [billion-context](https://github.com/ranxianglei/billion-context) | Long sessions | Context-compression plugin; summarizes/serves only the needed history in month-long sessions                                    | OpenCode native plugin (`bili plugin install opencode`) |
| [Ponytail](https://github.com/DietrichGebert/ponytail)            | Code volume   | Lazy senior dev: the smallest complete diff, reuse first, no unrequested abstractions                                           | OpenCode plugin + skill                                 |

## 1. CodeGraph — local code knowledge graph

**What the video explains**

- Index a project directory: CodeGraph builds a syntax/symbol graph of files,
  functions, variables and modules and stores relations in a local SQLite DB.
- It exposes that graph through an **MCP server**. Hooks tell the agent to ask
  CodeGraph first on code questions ("what does this API do?", "where is this
  symbol used?"), instead of many grep/read tool calls. Relationships come back
  in exponentially fewer tokens, and the whole thing is local (no source leaves
  the machine; telemetry can be disabled).
- Best fit: large codebases and open-source contribution.

**Install (machine, once)**

```bash
npm i -g @colbymchenry/codegraph
codegraph --version
codegraph install --target opencode --location global --yes
# adds mcp.servers.codegraph -> `codegraph serve --mcp` to the OpenCode config
# and appends a CodeGraph section to the global AGENTS.md
```

**Per repository**

```bash
cd <repo>
codegraph init          # creates .codegraph/ (keep it gitignored)
codegraph status        # files / nodes / edges / DB size
codegraph explore "symbol or question"   # same result as the MCP tool, from a shell
```

OpenCode picks up the MCP server on the next session; `opencode mcp list`
should show `codegraph connected`. Use the `codegraph_explore` tool first.

## 2. RTK — Rust Token Killer

**What the video explains**

- RTK is a local binary that wraps shell commands and shrinks their output
  before the LLM reads it (output tokens are billed higher than input). Four or
  five lines of `git push` become one or two; test logs become failures only.
- Installed as a hook/plugin, it is "install and forget". `rtk gain` shows
  measured savings. `rtk bypass <cmd>` runs the raw command.
- The video mentions 60–90% reduction on common dev commands (100+ filters:
  Git, GitHub CLI, npm/pnpm/vitest/tsc/Next.js, pytest/ruff, cargo, Go, etc.).

**Install (machine, once)**

```powershell
winget install rtk-ai.rtk          # Windows
# macOS: brew install rtk    Linux/macOS/WSL/Git Bash: install.sh from the repo
rtk init -g --opencode             # writes ~/.config/opencode/plugins/rtk.ts
rtk init --show                    # expect "OpenCode: plugin installed"
rtk gain                           # savings dashboard
```

RTK's OpenCode plugin supports both OpenCode 2.0 (`execute.before`) and 1.x
(1.18.29+). Restart OpenCode after installing.

**Per repository:** nothing to commit. Optionally mention `rtk` in the repo
`AGENTS.md` (this kit's managed block does).

## 3. Caveman — terse output skill

**What the video explains**

- Caveman makes the LLM answer in broken-English "caveman" style: answer first,
  ceremony gone, every technical fact kept. We only need the answer, not
  grammar, so output cost drops.
- The skill alone is enough; the repo also ships a bigger CLI/plugin ecosystem
  (modes: caveman, ultracave, megacave; commands like `/caveman`,
  `/caveman-review`, `/caveman-compress`).

**Install (machine, once)**

```bash
# Full OpenCode integration (plugin + skills + AGENTS.md rules):
npx -y github:JuliusBrussee/caveman -- --only opencode
# or from a checkout:
node installer/install.js --only opencode

# Skill only (no plugin/proxy):
npx skills add JuliusBrussee/caveman -g
```

On OpenCode 2.x the installer drops the plugin in the global config's
`plugins` directory, adds skills/commands, and writes the ruleset block into
the global `AGENTS.md` (checked on OpenCode 2.0.22+). Because the rules are
fixed text, subagents keep caveman style until removed.

**Per repository:** `.opencode/skill/caveman/` is vendored here (Apache-2.0,
see `ATTRIBUTION.md` and `LICENSE`).

## 4. billion-context — long-session compression

**What the video explains**

- Long sessions re-read all previous conversation each call. billion-context
  sits in the middle, summarizes the conversation and lets the model fetch only
  what it needs (cache-hit style), instead of reading months of history. The
  repo targets month-long single sessions and 100K context windows.

**Install (machine, once)**

```bash
npm i -g billion-context           # Windows default prefix works
bili plugin install opencode       # native plugin for OpenCode 1.x and 2.x
# launcher alternative: bili opencode
```

What `bili plugin install opencode` does (and the manual equivalent):

- Registers the plugin in the real OpenCode config (OpenCode 2.x resolves this
  through a shim directory pointing at
  `dist/agent/opencode-native.js`; the bare npm name does not work on 2.x).
- Sets `compaction.auto = false` so OpenCode's native auto-compaction does not
  double-compress.
- Keeps a backup of the config (`.bili-bak`). State/logs live under the user
  state dir (`~/.local/state/billion-context/`), not in the repo.

**Per repository:** nothing to commit. The plugin is global, so every repo
session benefits.

## 5. Ponytail — lazy senior developer

**What the video explains**

- Ponytail is a "senior developer in your terminal": before writing code it
  checks whether the code needs to exist, reuses what is already in the
  codebase, prefers stdlib/platform/deps, and otherwise writes the minimum code
  that works. Reports in one-line style and ends with what was skipped/not
  checked.
- It reduces both code volume and output tokens. Levels: lite, full (default),
  ultra.

**Install (machine, once)**

```bash
opencode plugin add @dietrichgebert/ponytail
```

Or add to the global/project config:

```json
{ "plugins": ["@dietrichgebert/ponytail"] }
```

OpenCode 2 loads `.opencode/plugins/index.js` from a project checkout
automatically, so a repo-local `.opencode/plugins/` directory works too (the
path in `plugins` must be a directory, not a `.mjs` file). The repo also ships
commands (`/ponytail`, `/ponytail-review`, `/ponytail-audit`, `/ponytail-debt`,
`/ponytail-gain`, `/ponytail-help`, `/ponytail-task-to-pr`) and a compact
`AGENTS.md` ruleset.

**Per repository:** `.opencode/skill/ponytail/` is vendored here (MIT, see
`ATTRIBUTION.md` and `LICENSE`). The plugin is optional; the skill and the
managed `AGENTS.md` block carry the core rules.

## Harness-level levers (from the second half of the video)

1. **Compact early.** Do not fill the context window to 90% and then compress:
   recall degrades ("the brain has to work harder to remember"), which hurts
   output quality and cost. Run the host's compact (`/compact`) around **30–40%
   of the window**. The video cites a paper proving value does not drop and
   output cost falls (paper link in the description:
   <https://arxiv.org/abs/2611.05306>).
2. **Pick the model per phase.** Strong/expensive models (Opus/Sol-class) for
   planning and heavy lifting; mid/small models (Sonnet-class or cheaper) for
   implementation and mechanical edits.
3. **Model-switching harnesses.** If you want automatic switching, look at
   oh-my-* harnesses (oh-my-codex, oh-my-claudecode, oh-my-pi); the video also
   mentions JCode, Hax, Pi and OpenCode as harnesses worth trying.

## Apply to a repository with OpenMySet

```bash
# 1. Issue-first workflow (templates, gate, skills, labels script, ruleset script)
node OpenMySet/scripts/apply-workflow.mjs --target ../my-project --repo owner/my-project

# 2. AI usage optimization stack (AGENTS block, skills, .gitignore, guide)
node OpenMySet/scripts/apply-ai-stack.mjs --target ../my-project
# options: --dry-run to preview, --force to overwrite existing files

# 3. After the workflow PR lands on main, finish GitHub settings:
node scripts/sync-labels.mjs --repo owner/my-project
node scripts/setup-ruleset.mjs --repo owner/my-project
```

`apply-ai-stack.mjs` is idempotent: re-running it leaves the managed
`AGENTS.md` block untouched, skips existing skills unless `--force` is passed,
and only adds missing `.gitignore` patterns (`.codegraph/`).

### What the kit adds to a repository

| Path                                              | Purpose                                                                                |
| ------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `AGENTS.md` `<!-- BEGIN:ai-usage-stack -->` block | Tells every agent the order: CodeGraph → RTK → Ponytail/Caveman → compact/model switch |
| `.opencode/skill/ai-usage-stack/SKILL.md`         | On-demand checklist for the stack                                                      |
| `.opencode/skill/ponytail/`                       | Vendored Ponytail skill + MIT license/attribution                                      |
| `.opencode/skill/caveman/`                        | Vendored Caveman skill + Apache-2.0 license/notice/attribution                         |
| `docs/AI_USAGE_OPTIMIZATION.md`                   | This guide                                                                             |
| `.gitignore`                                      | `.codegraph/` so the local index is never committed                                    |

## Verify the machine setup

```bash
codegraph --version && codegraph status <repo>       # indexed, nodes/edges shown
rtk --version && rtk gain                            # filters + savings dashboard
opencode mcp list                                    # codegraph connected
opencode plugin list                                 # rtk, billion-context, ponytail...
opencode debug config                                # config parses, plugin paths resolve
```

Keep a backup of the OpenCode config before bulk plugin installs. On Windows
the global config is `%USERPROFILE%\.config\opencode\opencode.jsonc`; on
macOS/Linux it is `~/.config/opencode/opencode.jsonc`.

## Sources

- Video: <https://youtu.be/rIjwrZO_jbY> — "OPTIMIZE AI USAGE LIKE WE'RE BROKE",
  saiyam (IIT)
- Toolkit page: <https://saiyameh.bearblog.dev/stack/>
- CodeGraph: <https://github.com/colbymchenry/codegraph>
- RTK: <https://github.com/rtk-ai/rtk>
- billion-context: <https://github.com/ranxianglei/billion-context>
- Caveman: <https://github.com/JuliusBrussee/caveman>
- Ponytail: <https://github.com/DietrichGebert/ponytail>
- Other links from the description: <https://usehax.dev/>,
  <https://github.com/1jehuang/jcode>,
  <https://github.com/Yeachan-Heo/oh-my-codex>,
  <https://github.com/Yeachan-Heo/oh-my-claudecode>, <https://pi.dev/>,
  <https://omp.sh/>
