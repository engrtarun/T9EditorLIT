#!/usr/bin/env node
/**
 * Create or update the "Protect main: issue & label gate" ruleset.
 *
 * Usage:
 *   node scripts/setup-ruleset.mjs [--repo owner/repo] [--branch main]
 *                                  [--admin-bypass] [--dry-run]
 *
 * Requires an authenticated `gh` CLI with admin permission on the repository.
 * The ruleset requires the `Issue & label gate` status check (GitHub Actions
 * integration ID 15368), blocks force-pushes (non_fast_forward), and blocks
 * branch deletion. Existing ruleset with the same name is updated in place.
 */
import { execFileSync } from "node:child_process";

const RULESET_NAME = "Protect main: issue & label gate";

function parseArgs(argv) {
  const options = {
    repo: "",
    branch: "main",
    adminBypass: false,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo") {
      options.repo = argv[++i] || "";
    } else if (arg === "--branch") {
      options.branch = argv[++i] || "";
    } else if (arg === "--admin-bypass") {
      options.adminBypass = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function resolveRepo(explicitRepo) {
  let repo = explicitRepo.trim();
  if (!repo) {
    repo = execFileSync("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    throw new Error(`Repository must be in owner/repo form; got "${repo}".`);
  }
  return repo;
}

function ghApi(args, input) {
  const output = execFileSync("gh", ["api", ...args], {
    encoding: "utf8",
    input,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return output.trim() ? JSON.parse(output) : null;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(
      "Usage: node scripts/setup-ruleset.mjs [--repo owner/repo] [--branch main] [--admin-bypass] [--dry-run]",
    );
    return;
  }
  if (!/^[A-Za-z0-9._/-]+$/.test(options.branch)) {
    throw new Error(`Invalid branch name: ${options.branch}`);
  }
  const repo = resolveRepo(options.repo);

  const payload = {
    name: RULESET_NAME,
    target: "branch",
    enforcement: "active",
    conditions: {
      ref_name: {
        include: [`refs/heads/${options.branch}`],
        exclude: [],
      },
    },
    rules: [
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: false,
          do_not_enforce_on_create: false,
          required_status_checks: [
            {
              context: "Issue & label gate",
              integration_id: 15368,
            },
          ],
        },
      },
      { type: "non_fast_forward" },
      { type: "deletion" },
    ],
  };
  if (options.adminBypass) {
    payload.bypass_actors = [{ actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" }];
  }

  if (options.dryRun) {
    console.log(`[dry-run] Target repository: ${repo}`);
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  const existing = ghApi([`repos/${repo}/rulesets`]);
  const match = Array.isArray(existing)
    ? existing.find((ruleset) => ruleset?.name === RULESET_NAME)
    : null;

  const result = match
    ? ghApi(
        [`repos/${repo}/rulesets/${match.id}`, "--method", "PUT", "--input", "-"],
        JSON.stringify(payload),
      )
    : ghApi(
        [`repos/${repo}/rulesets`, "--method", "POST", "--input", "-"],
        JSON.stringify(payload),
      );

  console.log(
    `${match ? "Updated" : "Created"} ruleset "${RULESET_NAME}" (id ${result?.id ?? "unknown"}) on ${repo} for refs/heads/${options.branch}.`,
  );
  if (!options.adminBypass) {
    console.log(
      "Admin bypass was not granted. Maintainers and automation should still merge through PRs.",
    );
  }
}

main().catch((error) => {
  const detail = String(error.stderr || "").trim();
  console.error(`setup-ruleset failed: ${error.message}${detail ? `\n${detail}` : ""}`);
  process.exitCode = 1;
});
