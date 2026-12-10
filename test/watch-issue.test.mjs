import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { WATCH_MARKER, budgetWebhookPayload, buildIssueBody, changeComment, decodeState } from '../lib/watch-issue.mjs';

const state = { schemaVersion: 1, checkedAt: '2026-12-09T00:00:00Z', models: [{ id: 'gpt-4o', inputCostPer1M: 2.5 }], notices: [] };

describe('watch issue state', () => {
  it('round-trips the snapshot through the issue body', () => {
    const body = buildIssueBody('### report', state);
    assert.ok(body.startsWith(WATCH_MARKER));
    assert.deepEqual(decodeState(body), state);
  });

  it('ignores bodies without a valid snapshot', () => {
    assert.equal(decodeState('no state here'), null);
    assert.equal(decodeState('<!-- tokencalc-watch-state:not-base64-json -->'), null);
    assert.equal(decodeState(undefined), null);
  });
});

describe('changeComment', () => {
  it('lists alertable changes and skips baselines and usage churn', () => {
    const markdown = '### TokenCalc AI model watch\n\n**Changes since the last check:**\n\n- GPT-4o input price fell: $2.50 → $1.25 per 1M tokens\n\n| Model |';
    const report = { baseline: false, markdown, changes: [{ type: 'price' }] };
    assert.match(changeComment(report), /1 change\(s\)[\s\S]*GPT-4o input price fell/);
    assert.equal(changeComment({ ...report, baseline: true }), null);
    assert.equal(changeComment({ ...report, changes: [{ type: 'model-added' }] }), null);
  });
});

describe('budgetWebhookPayload', () => {
  const info = { repository: 'acme/app', prNumber: 7, prUrl: 'https://github.com/acme/app/pull/7', status: 'exceeded', costUsd: '0.61', maxUsd: '0.50' };
  it('uses each service format', () => {
    assert.deepEqual(Object.keys(budgetWebhookPayload('https://hooks.slack.com/services/x', info)), ['text']);
    assert.deepEqual(Object.keys(budgetWebhookPayload('https://discord.com/api/webhooks/x', info)), ['content']);
    assert.equal(budgetWebhookPayload('https://example.com/h', info).prNumber, 7);
    assert.match(budgetWebhookPayload('https://hooks.slack.com/services/x', info).text, /PR #7: estimated \$0.61 is over the \$0.50 limit/);
  });
});

it('changeComment posts spend alerts even when no model changed', () => {
  const comment = changeComment({
    baseline: false,
    changes: [],
    markdown: '',
    spend: { alerts: [{ type: 'budget', text: 'On track to spend $620/month, over your $500 budget.' }] },
  });
  assert.match(comment, /AI spend alerts/);
  assert.match(comment, /- On track to spend \$620\/month/);
  assert.equal(changeComment({ baseline: false, changes: [], spend: { alerts: [] } }), null);
});
