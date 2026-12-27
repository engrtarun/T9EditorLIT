#!/usr/bin/env node
/**
 * Repo-agnostic PR governance gate for this repository.
 *
 * Validates that a pull request:
 *   1. References at least one open issue in this repository using a supported
 *      keyword (`Closes/Fixes/Resolves/Refs #N`), per the GitHub Issues rule.
 *   2. Links to an issue that has a GitHub issue type (`Bug`, `Feature`, or
 *      `Task`) and tracks the work in a milestone (on the issue or the PR).
 *   3. Carries valid orthogonal label facets per the GitHub labels policy:
 *        - exactly one type/* label (or one legacy bug/enhancement fallback)
 *        - 1-2 area/* labels
 *        - at most one status/* label
 *        - at most one combined priority/* or severity:* label
 *        - at most 8 labels total
 *
 * Draft PRs are skipped until ready_for_review. Runtime uses only Node 20+
 * built-ins and the GitHub REST API with the workflow's GITHUB_TOKEN.
 */
import { pathToFileURL } from "node:url";

const ISSUE_REF_LIST_RE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|references?)\s*:?\s*((?:(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+)(?:\s*(?:,|and|&)\s*(?:(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+))*)/gi;
const ISSUE_REF_TOKEN_RE = /(?:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+))?#(\d+)/g;
const LEGACY_TYPE_LABELS = new Set(["bug", "enhancement"]);
const MAX_LABELS = 8;

/** Extract issue references from a PR body. */
export function extractIssueReferences(body, repoFullName) {
  const refs = [];
  const crossRepo = [];
  const repo = String(repoFullName || "").toLowerCase();
  const text = String(body || "");
  for (const phrase of text.matchAll(ISSUE_REF_LIST_RE)) {
    for (const match of phrase[1].matchAll(ISSUE_REF_TOKEN_RE)) {
      const [, owner, name, rawNumber] = match;
      const number = Number(rawNumber);
      if (!Number.isSafeInteger(number) || number <= 0) continue;
      if (owner && name && `${owner}/${name}`.toLowerCase() !== repo) {
        const crossRef = `${owner}/${name}#${number}`;
        if (!crossRepo.includes(crossRef)) crossRepo.push(crossRef);
        continue;
      }
      if (!refs.includes(number)) refs.push(number);
    }
  }
  return { refs, crossRepo };
}

/** Validate label facets from a PR's label names. */
export function validateLabelFacets(labels = []) {
  const names = labels
    .map((label) => (typeof label === "string" ? label : label?.name))
    .filter((name) => typeof name === "string" && name.length > 0);
  const errors = [];
  const byPrefix = (prefix) => names.filter((name) => name.startsWith(prefix));

  const typeNames = byPrefix("type/");
  const legacyTypes = names.filter((name) => LEGACY_TYPE_LABELS.has(name));
  if (typeNames.length > 1) {
    errors.push(
      `Use exactly one type/* label; found ${typeNames.length}: ${typeNames.join(", ")}.`,
    );
  } else if (typeNames.length === 0 && legacyTypes.length > 1) {
    errors.push(`Use only one type label; found legacy labels: ${legacyTypes.join(", ")}.`);
  } else if (typeNames.length === 0 && legacyTypes.length === 0) {
    errors.push(
      "Missing type facet: add one type/* label (for example type/feature, type/bug, type/perf, type/chore, type/docs) or a legacy bug/enhancement label.",
    );
  }

  const areaNames = byPrefix("area/");
  if (areaNames.length < 1) {
    errors.push(
      "Missing area facet: add 1-2 area/* labels (for example area/api, area/ui, area/data, area/workflow).",
    );
  } else if (areaNames.length > 2) {
    errors.push(`Use 1-2 area/* labels; found ${areaNames.length}: ${areaNames.join(", ")}.`);
  }

  const statusNames = byPrefix("status/");
  if (statusNames.length > 1) {
    errors.push(
      `Use at most one status/* label; found ${statusNames.length}: ${statusNames.join(", ")}.`,
    );
  }

  const priorityNames = names.filter(
    (name) => name.startsWith("priority/") || name.startsWith("severity:"),
  );
  if (priorityNames.length > 1) {
    errors.push(
      `Use at most one priority/* or severity:* label; found ${priorityNames.length}: ${priorityNames.join(", ")}.`,
    );
  }

  if (names.length > MAX_LABELS) {
    errors.push(
      `Keep total labels at ${MAX_LABELS} or fewer; found ${names.length}: ${names.join(", ")}.`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    facets: {
      type: typeNames.length > 0 ? typeNames : legacyTypes,
      area: areaNames,
      status: statusNames,
      priority: priorityNames,
      total: names.length,
    },
  };
}

function issueTypeName(issue) {
  if (!issue) return "";
  if (typeof issue.type === "string") return issue.type.trim();
  return typeof issue.type?.name === "string" ? issue.type.name.trim() : "";
}

/**
 * Evaluate governance for a PR payload. `getIssue(number)` must return the
 * GitHub issue response, or null when the issue does not exist. `milestone`
 * is the PR milestone object (or null).
 *
 * @param {{
 *   repoFullName: string,
 *   body: string,
 *   labels?: Array<string | { name?: string }>,
 *   milestone?: { title?: string } | string | null,
 *   getIssue: (number: number) => Promise<any>,
 * }} input
 */
export async function evaluatePullRequest(input) {
  const { repoFullName, body, labels = [], milestone = null, getIssue } = input;
  const errors = [];
  const warnings = [];
  const linkedIssues = [];
  const { refs, crossRepo } = extractIssueReferences(body, repoFullName);

  if (refs.length === 0 && crossRepo.length > 0) {
    errors.push(
      `PR body references an issue outside ${repoFullName} (${crossRepo.join(", ")}). Link an open issue in this repository with Closes/Fixes/Resolves/Refs #N.`,
    );
  } else if (refs.length === 0) {
    errors.push(
      "Missing linked issue: add `Closes #N`, `Fixes #N`, `Resolves #N`, or `Refs #N` to the PR description (N must be an open issue in this repository).",
    );
  } else {
    for (const number of refs) {
      const issue = await getIssue(number);
      if (!issue) {
        warnings.push(`#${number} was not found in ${repoFullName}.`);
        continue;
      }
      if (issue.pull_request) {
        warnings.push(`#${number} is a pull request, not an issue.`);
        continue;
      }
      if (issue.state !== "open") {
        warnings.push(
          `#${number} is ${issue.state || "not open"}; link an open issue or reopen it.`,
        );
        continue;
      }
      linkedIssues.push({
        number: issue.number ?? number,
        title: issue.title || "",
        typeName: issueTypeName(issue),
        milestoneTitle: issue.milestone?.title || "",
        milestoneNumber: issue.milestone?.number ?? null,
      });
    }
    if (linkedIssues.length === 0) {
      errors.push(
        `No open issue in ${repoFullName} matched the PR reference(s) ${refs
          .map((n) => `#${n}`)
          .join(", ")}. ${warnings.length ? warnings.join(" ") : ""}`.trim(),
      );
    }
  }

  const hasIssueType = linkedIssues.some((issue) => issue.typeName.length > 0);
  const prMilestoneTitle = typeof milestone === "string" ? milestone : milestone?.title || "";
  const hasMilestone =
    Boolean(prMilestoneTitle) || linkedIssues.some((issue) => Boolean(issue.milestoneTitle));

  if (linkedIssues.length > 0 && !hasIssueType) {
    errors.push(
      "Linked issue(s) have no issue type: set Task, Feature, or Bug on the linked issue before merge.",
    );
  }
  if (linkedIssues.length > 0 && !hasMilestone) {
    errors.push(
      "No milestone found: assign a milestone to the linked issue (preferred) or this PR before merge.",
    );
  }

  const labelResult = validateLabelFacets(labels);
  errors.push(...labelResult.errors);

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    linkedIssues,
    tracking: {
      issueType: hasIssueType,
      milestone: hasMilestone,
      milestoneTitle:
        prMilestoneTitle ||
        linkedIssues.find((issue) => issue.milestoneTitle)?.milestoneTitle ||
        "",
    },
    facets: labelResult.facets,
  };
}

async function githubRequest({ token, apiUrl, path }) {
  const response = await fetch(`${apiUrl}${path}`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "issue-workflow-label-gate",
    },
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`GitHub API ${response.status} for ${path}: ${detail.slice(0, 500)}`);
  }
  return response.json();
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  const repoFullName = process.env.GITHUB_REPOSITORY;
  const prNumber = Number(process.env.PR_NUMBER);
  const apiUrl = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");

  if (!token) throw new Error("GITHUB_TOKEN is required.");
  if (!repoFullName || !/^[^/]+\/[^/]+$/.test(repoFullName)) {
    throw new Error("GITHUB_REPOSITORY must be in owner/repo form.");
  }
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error("PR_NUMBER must be a positive integer.");
  }

  const pr = await githubRequest({
    token,
    apiUrl,
    path: `/repos/${repoFullName}/pulls/${prNumber}`,
  });
  if (!pr) throw new Error(`PR #${prNumber} not found in ${repoFullName}.`);

  console.log(
    `Issue & label gate ΓÇö ${repoFullName} PR #${prNumber}: ${pr.title || "(untitled)"}`,
  );

  if (pr.draft) {
    console.log("PR is a draft; skipping governance validation until ready_for_review.");
    return;
  }

  const result = await evaluatePullRequest({
    repoFullName,
    body: pr.body || "",
    labels: pr.labels || [],
    milestone: pr.milestone || null,
    getIssue: (number) =>
      githubRequest({
        token,
        apiUrl,
        path: `/repos/${repoFullName}/issues/${number}`,
      }),
  });

  console.log(
    `Linked issue(s): ${
      result.linkedIssues.length
        ? result.linkedIssues.map((issue) => `#${issue.number} ${issue.title}`).join("; ")
        : "(none)"
    }`,
  );
  console.log(
    `Labels (${result.facets.total}): ${(pr.labels || []).map((l) => l.name).join(", ") || "(none)"}`,
  );
  console.log(
    `Facets: type=${result.facets.type.join(",") || "-"} area=${result.facets.area.join(",") || "-"} status=${result.facets.status.join(",") || "-"} priority=${result.facets.priority.join(",") || "-"}`,
  );
  console.log(
    `Tracking: issueType=${result.tracking.issueType ? "ok" : "missing"} milestone=${
      result.tracking.milestone ? result.tracking.milestoneTitle || "ok" : "missing"
    }`,
  );

  for (const warning of result.warnings) {
    console.log(`::warning title=Issue reference::${warning}`);
  }

  if (!result.ok) {
    console.error("\nIssue & label gate FAILED:");
    for (const error of result.errors) {
      console.error(`::error title=Issue & label gate::${error}`);
      console.error(`- ${error}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log("\nIssue & label gate PASSED.");
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main().catch((error) => {
    console.error(`::error title=Issue & label gate::${error.message}`);
    console.error(error.stack || String(error));
    process.exitCode = 1;
  });
}
