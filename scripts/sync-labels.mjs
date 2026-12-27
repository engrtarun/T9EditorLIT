#!/usr/bin/env node
/**
 * Create or update the generic issue-workflow label catalog in a GitHub repo.
 *
 * Usage:
 *   node scripts/sync-labels.mjs [--repo owner/repo] [--dry-run]
 *
 * Requires the authenticated GitHub CLI (`gh`). Labels are upserted with
 * `--force`, so existing labels with the same facet names get the catalog color
 * and description. No labels are deleted or renamed.
 */
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const KIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const options = { repo: "", dryRun: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo") {
      options.repo = argv[++i] || "";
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

function validateLabels(labels) {
  if (!Array.isArray(labels) || labels.length === 0) {
    throw new Error("config/labels.json must contain a non-empty JSON array.");
  }
  const names = new Set();
  for (const label of labels) {
    const name = typeof label?.name === "string" ? label.name.trim() : "";
    const color = typeof label?.color === "string" ? label.color.trim() : "";
    const description = typeof label?.description === "string" ? label.description.trim() : "";
    if (!name) throw new Error("Every label needs a non-empty name.");
    if (names.has(name.toLowerCase())) {
      throw new Error(`Duplicate label in config/labels.json: ${name}`);
    }
    names.add(name.toLowerCase());
    if (!/^[0-9a-fA-F]{6}$/.test(color)) {
      throw new Error(`Label ${name} has invalid color "${label?.color}".`);
    }
    if (description.length > 100) {
      throw new Error(`Label ${name} description is ${description.length} chars; max is 100.`);
    }
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log("Usage: node scripts/sync-labels.mjs [--repo owner/repo] [--dry-run]");
    return;
  }

  const labels = JSON.parse(await readFile(path.join(KIT_ROOT, "config", "labels.json"), "utf8"));
  validateLabels(labels);
  const repo = resolveRepo(options.repo);

  console.log(`Syncing ${labels.length} labels to ${repo}...`);
  for (const label of labels) {
    if (options.dryRun) {
      console.log(`[dry-run] ${label.name} (${label.color}) - ${label.description}`);
      continue;
    }
    execFileSync(
      "gh",
      [
        "label",
        "create",
        label.name,
        "--repo",
        repo,
        "--color",
        label.color,
        "--description",
        label.description,
        "--force",
      ],
      { stdio: "inherit" },
    );
  }
  console.log(
    options.dryRun
      ? `Dry run complete: ${labels.length} labels would be synced.`
      : `Done: ${labels.length} labels synced to ${repo}.`,
  );
}

main().catch((error) => {
  console.error(`sync-labels failed: ${error.message}`);
  process.exitCode = 1;
});
