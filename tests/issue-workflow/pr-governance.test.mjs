import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluatePullRequest,
  extractIssueReferences,
  validateLabelFacets,
} from "../../.github/scripts/validate-pr-governance.mjs";

const REPO = "acme/widget";
const VALID_LABELS = ["type/chore", "area/workflow", "priority/high", "status/in-review"];
const OPEN_ISSUE = {
  number: 11,
  title: "[Chore] Add contributor workflow templates and GitHub skills",
  state: "open",
  type: { name: "Task" },
  milestone: { number: 3, title: "Contributor Workflow & Repo Governance" },
};

test("extractIssueReferences finds same-repo refs and separates cross-repo refs", () => {
  const result = extractIssueReferences(
    "Closes #11 and refs acme/widget#12; closes other/repo#4, Refs #13",
    REPO,
  );
  assert.deepEqual(result.refs, [11, 12, 13]);
  assert.deepEqual(result.crossRepo, ["other/repo#4"]);
});

test("validateLabelFacets accepts orthogonal facets and rejects missing facets", () => {
  const valid = validateLabelFacets(VALID_LABELS);
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.facets.type, ["type/chore"]);
  assert.deepEqual(valid.facets.area, ["area/workflow"]);
  assert.equal(valid.facets.total, 4);

  const missingType = validateLabelFacets(["area/workflow"]);
  assert.equal(missingType.ok, false);
  assert.match(missingType.errors.join(" "), /Missing type facet/);

  const tooManyAreas = validateLabelFacets(["type/feature", "area/api", "area/ui", "area/data"]);
  assert.equal(tooManyAreas.ok, false);
  assert.match(tooManyAreas.errors.join(" "), /Use 1-2 area\/\* labels/);
});

test("evaluatePullRequest passes with an open typed issue in a milestone and valid labels", async () => {
  const result = await evaluatePullRequest({
    repoFullName: REPO,
    body: "Summary\n\nRefs #11",
    labels: VALID_LABELS,
    milestone: null,
    getIssue: async (number) => (number === OPEN_ISSUE.number ? OPEN_ISSUE : null),
  });
  assert.equal(result.ok, true);
  assert.equal(result.linkedIssues.length, 1);
  assert.equal(result.linkedIssues[0].typeName, "Task");
  assert.equal(result.tracking.issueType, true);
  assert.equal(result.tracking.milestone, true);
  assert.equal(result.tracking.milestoneTitle, "Contributor Workflow & Repo Governance");
});

test("evaluatePullRequest accepts a PR milestone when the linked issue has none", async () => {
  const result = await evaluatePullRequest({
    repoFullName: REPO,
    body: "Closes #11",
    labels: VALID_LABELS,
    milestone: { title: "Contributor Workflow & Repo Governance" },
    getIssue: async () => ({ ...OPEN_ISSUE, milestone: null }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.tracking.milestone, true);
  assert.equal(result.tracking.milestoneTitle, "Contributor Workflow & Repo Governance");
});

test("evaluatePullRequest fails when no milestone exists on the issue or PR", async () => {
  const result = await evaluatePullRequest({
    repoFullName: REPO,
    body: "Closes #11",
    labels: VALID_LABELS,
    milestone: null,
    getIssue: async () => ({ ...OPEN_ISSUE, milestone: null }),
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /No milestone found/);
});

test("evaluatePullRequest fails when the linked issue has no issue type", async () => {
  const result = await evaluatePullRequest({
    repoFullName: REPO,
    body: "Closes #11",
    labels: VALID_LABELS,
    milestone: null,
    getIssue: async () => ({ ...OPEN_ISSUE, type: null }),
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /no issue type/);
});

test("evaluatePullRequest rejects closed issues and PR-as-issue references", async () => {
  const closed = await evaluatePullRequest({
    repoFullName: REPO,
    body: "Closes #11",
    labels: VALID_LABELS,
    getIssue: async () => ({ ...OPEN_ISSUE, state: "closed" }),
  });
  assert.equal(closed.ok, false);
  assert.match(closed.errors.join(" "), /No open issue/);

  const prRef = await evaluatePullRequest({
    repoFullName: REPO,
    body: "Closes #12",
    labels: VALID_LABELS,
    getIssue: async () => ({ ...OPEN_ISSUE, number: 12, pull_request: {} }),
  });
  assert.equal(prRef.ok, false);
  assert.match(prRef.errors.join(" "), /No open issue/);
});

test("evaluatePullRequest rejects missing issue references and cross-repo-only refs", async () => {
  const missing = await evaluatePullRequest({
    repoFullName: REPO,
    body: "No linked issue here",
    labels: VALID_LABELS,
    getIssue: async () => OPEN_ISSUE,
  });
  assert.equal(missing.ok, false);
  assert.match(missing.errors.join(" "), /Missing linked issue/);

  const crossRepo = await evaluatePullRequest({
    repoFullName: REPO,
    body: "Closes other/repo#11",
    labels: VALID_LABELS,
    getIssue: async () => OPEN_ISSUE,
  });
  assert.equal(crossRepo.ok, false);
  assert.match(crossRepo.errors.join(" "), /outside acme\/widget/);
});

test("validateLabelFacets enforces the 8-label cap and single priority/status facets", () => {
  const tooMany = validateLabelFacets([
    ...VALID_LABELS,
    "needs:verification",
    "ci/actions",
    "area/api",
    "type/feature",
    "severity:high",
  ]);
  assert.equal(tooMany.ok, false);
  const joined = tooMany.errors.join(" ");
  assert.match(joined, /Use exactly one type\/\* label/);
  assert.match(joined, /Use at most one priority\/\* or severity:\* label/);
  assert.match(joined, /Keep total labels at 8 or fewer/);
});
