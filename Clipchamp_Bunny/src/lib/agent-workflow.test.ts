import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * AGENTS.md §17 makes GitHub Issues mandatory: "no issue, no work".
 * Prose alone rots, so this guard fails the suite if the rule, the issue
 * forms, the workflow guide, or the github-issues skill silently disappear.
 */
const repoRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..');
const read = (rel: string) => readFileSync(resolve(repoRoot, rel), 'utf8');
const exists = (rel: string) => existsSync(resolve(repoRoot, rel));

test('AGENTS.md keeps the mandatory no-issue-no-work rule', () => {
  const agents = read('AGENTS.md');
  assert.match(agents, /No issue, no work/i, 'top-level rule must stay visible');
  assert.match(agents, /## 17\. GitHub Issues/, 'section 17 must stay in AGENTS.md');
  assert.match(agents, /github-issues/, 'AGENTS.md must point at the skill');
  assert.match(agents, /Refs #<n>|Closes #<n>/, 'commits must reference the issue');
});

test('issue forms exist, set types, and disable blank issues', () => {
  const forms = [
    ['.github/ISSUE_TEMPLATE/bug.yml', /^type:\s*bug$/m],
    ['.github/ISSUE_TEMPLATE/feature.yml', /^type:\s*feature$/m],
    ['.github/ISSUE_TEMPLATE/task.yml', /^type:\s*task$/m]
  ] as const;

  for (const [rel, typePattern] of forms) {
    assert.ok(exists(rel), `${rel} must exist`);
    const yaml = read(rel);
    assert.match(yaml, typePattern, `${rel} must set its issue type`);
    assert.match(yaml, /^labels:\s*\["needs-triage"\]$/m, `${rel} must start in triage`);
    assert.match(yaml, /validations:\s*\n\s*required:\s*true/, `${rel} needs required fields`);
  }

  assert.ok(exists('.github/ISSUE_TEMPLATE/config.yml'), 'template config must exist');
  assert.match(
    read('.github/ISSUE_TEMPLATE/config.yml'),
    /^blank_issues_enabled:\s*false$/m,
    'blank issues must stay disabled'
  );
});

test('github-issues skill and workflow guide are installed', () => {
  assert.ok(exists('.opencode/skill/github-issues/SKILL.md'), 'skill must exist');
  const skill = read('.opencode/skill/github-issues/SKILL.md');
  assert.match(skill, /^---\nname: github-issues\n/m, 'skill frontmatter must keep its name');
  assert.match(skill, /AGENTS\.md §17/, 'skill must point at the mandatory rule');
  assert.match(skill, /gh CLI is \*\*not installed\*\*|not installed/i);
  assert.match(skill, /tools\.github\.issue_write|github\.issue_write/);

  const guide = read('docs/GITHUB_ISSUES_WORKFLOW.md');
  assert.match(guide, /No issue, no work/i);
  assert.match(guide, /docs\.github\.com/, 'guide must cite official GitHub docs');
  assert.match(guide, /Pitfalls/i);

  assert.ok(exists('.opencode/skill/github-issues/ATTRIBUTION.md'), 'attribution required');
  assert.ok(exists('.opencode/skill/github-issues/LICENSE'), 'MIT license required');
});
