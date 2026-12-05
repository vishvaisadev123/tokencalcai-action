import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  COMMENT_MARKER,
  buildReport,
  diffModelReferences,
  ensureBudget,
  formatDelta,
  projectMonthly,
  usageCost,
} from '../lib/compare.mjs';

function report({ cost = 0.1, requests = 10, refs = [], tokens = 100, budget = null, usage = true } = {}) {
  return {
    scan: {
      modelReferences: refs.map(([modelId, references]) => ({ modelId, references })),
      promptOptimization: { estimatedStaticInputTokens: tokens },
    },
    usage: usage
      ? { provided: true, skipped: false, estimatedCostUsd: cost, models: [{ modelId: 'm', requests }] }
      : { provided: false },
    budget,
    warnings: [],
  };
}

describe('usage cost', () => {
  it('derives per-request cost and projects it monthly', () => {
    const cost = usageCost(report({ cost: 0.2, requests: 4 }));
    assert.deepEqual(cost, { costUsd: 0.2, requests: 4, perRequestUsd: 0.05 });
    assert.ok(Math.abs(projectMonthly(cost, 10_000) - 500) < 1e-9);
    assert.equal(projectMonthly(cost, 0), null);
  });

  it('returns null when no usage was supplied or it was skipped', () => {
    assert.equal(usageCost(report({ usage: false })), null);
    assert.equal(usageCost({ usage: { provided: true, skipped: true } }), null);
    assert.equal(usageCost(null), null);
  });
});

describe('model reference diff', () => {
  it('flags added, removed, and changed models', () => {
    const base = report({ refs: [['gpt-5-5', 2], ['claude-haiku-5-5', 1]] });
    const head = report({ refs: [['gpt-5-5', 3], ['claude-sonnet-5-5', 1]] });
    assert.deepEqual(diffModelReferences(base, head), [
      { modelId: 'claude-haiku-5-5', base: 1, head: 0, change: 'removed' },
      { modelId: 'claude-sonnet-5-5', base: 0, head: 1, change: 'added' },
      { modelId: 'gpt-5-5', base: 2, head: 3, change: 'changed' },
    ]);
  });
});

describe('formatDelta', () => {
  it('shows sign and percentage', () => {
    assert.equal(formatDelta(1, 1.5), '+$0.5000 (+50.0%)');
    assert.equal(formatDelta(2, 1), '−$1.00 (−50.0%)');
    assert.equal(formatDelta(1, 1), 'no change');
    assert.equal(formatDelta(null, 1), 'n/a');
  });
});

describe('buildReport', () => {
  it('renders the cost change and a passing budget', () => {
    const result = buildReport({
      base: report({ cost: 0.1, requests: 10 }),
      head: report({ cost: 0.15, requests: 10, budget: { status: 'pass', estimatedCostUsd: 0.15, maxUsd: 0.2, reasonCodes: [] } }),
      monthlyRequests: 100_000,
      usagePath: 'fixtures/ai-usage.jsonl',
    });
    assert.ok(result.markdown.startsWith(COMMENT_MARKER));
    assert.match(result.markdown, /✅ \*\*Budget passed:\*\*/);
    assert.ok(result.markdown.includes('| Projected monthly at 100,000 requests | $1,000 | $1,500 | +$500 (+50.0%) |'));
    assert.equal(result.budgetFailed, false);
  });

  it('fails on an exceeded or incomplete budget', () => {
    const exceeded = buildReport({ head: report({ budget: { status: 'exceeded', estimatedCostUsd: 1, maxUsd: 0.5, reasonCodes: [] } }) });
    assert.equal(exceeded.budgetFailed, true);
    const incomplete = buildReport({ head: report({ budget: { status: 'incomplete', estimatedCostUsd: 0, maxUsd: 1, reasonCodes: ['unpriced-models'] } }) });
    assert.equal(incomplete.budgetFailed, true);
    assert.ok(incomplete.markdown.includes('`unpriced-models`'));
  });

  it('notes when the base could not be audited', () => {
    const result = buildReport({ head: report({ refs: [['gpt-5-5', 1]] }), base: null });
    assert.ok(result.markdown.includes('Base branch could not be audited'));
    assert.equal(result.budgetStatus, 'not-set');
  });
});

describe('ensureBudget', () => {
  it('fails closed when the CLI returned no budget for a set limit', () => {
    const result = buildReport({ head: ensureBudget(report(), '0.5') });
    assert.equal(result.budgetFailed, true);
    assert.ok(result.markdown.includes('Budget not enforced'));
  });

  it('leaves reports alone when no limit is set or a budget exists', () => {
    const plain = report();
    assert.equal(ensureBudget(plain, ''), plain);
    const budgeted = report({ budget: { status: 'pass', estimatedCostUsd: 0.1, maxUsd: 1, reasonCodes: [] } });
    assert.equal(ensureBudget(budgeted, '1'), budgeted);
  });
});
