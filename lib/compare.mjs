/**
 * Pure helpers for the TokenCalc AI cost check: compare two `tokencalcai audit
 * --json` reports (PR base and head) and render the pull request comment.
 * No I/O here, so the logic can be unit-tested without a runner.
 */

export const COMMENT_MARKER = '<!-- tokencalc-ai-cost-check -->';

function sumRequests(usage) {
  return (usage?.models ?? []).reduce((total, model) => total + (model.requests ?? 0), 0);
}

/** Estimated cost and request count of the usage fixture in one report, or null. */
export function usageCost(report) {
  const usage = report?.usage;
  if (!usage?.provided || usage.skipped) return null;
  const requests = sumRequests(usage);
  // CLI 0.3.x reports only per-model costs, so total them when the sum is absent.
  const costUsd = usage.estimatedCostUsd
    ?? (usage.models ?? []).reduce((total, model) => total + (model.estimatedCostUsd ?? 0), 0);
  return {
    costUsd,
    requests,
    perRequestUsd: requests > 0 ? costUsd / requests : 0,
  };
}

/** Project a fixture's per-request cost to a monthly request volume. */
export function projectMonthly(cost, monthlyRequests) {
  if (!cost || !Number.isFinite(monthlyRequests) || monthlyRequests <= 0) return null;
  return cost.perRequestUsd * monthlyRequests;
}

function referenceMap(report) {
  const map = new Map();
  for (const ref of report?.scan?.modelReferences ?? []) {
    map.set(ref.modelId, (map.get(ref.modelId) ?? 0) + (ref.references ?? 0));
  }
  return map;
}

/** Per-model reference counts in base and head, with added/removed flags. */
export function diffModelReferences(base, head) {
  const before = referenceMap(base);
  const after = referenceMap(head);
  const ids = [...new Set([...before.keys(), ...after.keys()])].sort();
  return ids.map((modelId) => {
    const baseCount = before.get(modelId) ?? 0;
    const headCount = after.get(modelId) ?? 0;
    return {
      modelId,
      base: baseCount,
      head: headCount,
      change: baseCount === 0 ? 'added' : headCount === 0 ? 'removed' : headCount === baseCount ? 'same' : 'changed',
    };
  });
}

export function formatUsd(value) {
  if (value == null || !Number.isFinite(value)) return 'n/a';
  const abs = Math.abs(value);
  const digits = abs >= 100 ? 0 : abs >= 1 ? 2 : 4;
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function formatDelta(base, head, formatter = formatUsd) {
  if (base == null || head == null) return 'n/a';
  const delta = head - base;
  if (Math.abs(delta) < 1e-9) return 'no change';
  const sign = delta > 0 ? '+' : '−';
  const pct = base > 0 ? ` (${sign}${Math.abs((delta / base) * 100).toFixed(1)}%)` : '';
  return `${sign}${formatter(Math.abs(delta))}${pct}`;
}

const formatCount = (value) => (value == null ? 'n/a' : Number(value).toLocaleString('en-US'));

function staticPromptTokens(report) {
  return report?.scan?.promptOptimization?.estimatedStaticInputTokens ?? null;
}

/**
 * A CLI older than 0.4.0 ignores --max-usd and returns no budget. Treat that as
 * a failed check so an unenforced limit never looks like a pass.
 */
export function ensureBudget(head, maxUsd) {
  if (maxUsd === '' || maxUsd == null || head?.budget) return head;
  return {
    ...head,
    budget: {
      status: 'incomplete',
      maxUsd: Number(maxUsd),
      estimatedCostUsd: head?.usage?.estimatedCostUsd ?? 0,
      reasonCodes: ['cli-without-budget-support'],
    },
  };
}

function budgetLine(budget) {
  if (!budget) return null;
  const spend = `${formatUsd(budget.estimatedCostUsd)} of ${formatUsd(budget.maxUsd)}`;
  if (budget.status === 'pass') return `✅ **Budget passed:** ${spend}.`;
  if (budget.status === 'exceeded') return `❌ **Budget exceeded:** ${spend}.`;
  if (budget.reasonCodes?.includes('cli-without-budget-support')) {
    return '❌ **Budget not enforced:** this tokencalcai CLI version does not support `--max-usd`. Use 0.4.0 or later (`cli-version` input).';
  }
  const reasons = (budget.reasonCodes ?? []).map((code) => `\`${code}\``).join(', ');
  return `❌ **Budget check incomplete:** the usage data could not all be priced (${reasons}), so the check fails closed.`;
}

/**
 * Build the comparison and the Markdown comment.
 * @param {object} options
 * @param {object} options.head  Audit report for the PR head (required).
 * @param {object|null} options.base  Audit report for the PR base, or null.
 * @param {number} [options.monthlyRequests]  Optional monthly volume for a projection.
 * @param {string} [options.usagePath]  Display path of the usage fixture.
 */
export function buildReport({ head, base = null, monthlyRequests, usagePath }) {
  const headCost = usageCost(head);
  const baseCost = usageCost(base);
  const headMonthly = projectMonthly(headCost, monthlyRequests);
  const baseMonthly = projectMonthly(baseCost, monthlyRequests);
  const models = diffModelReferences(base, head);
  const budget = head?.budget ?? null;
  const budgetFailed = Boolean(budget && budget.status !== 'pass');

  const lines = [COMMENT_MARKER, '## TokenCalc AI cost check', ''];
  const budgetText = budgetLine(budget);
  if (budgetText) lines.push(budgetText, '');

  if (headCost) {
    lines.push(`### Usage fixture${usagePath ? ` \`${usagePath}\`` : ''}`, '');
    lines.push('| | Base | This PR | Change |', '| --- | ---: | ---: | ---: |');
    lines.push(
      `| Estimated cost of fixture | ${formatUsd(baseCost?.costUsd)} | ${formatUsd(headCost.costUsd)} | ${formatDelta(baseCost?.costUsd, headCost.costUsd)} |`
    );
    lines.push(
      `| Cost per request | ${formatUsd(baseCost?.perRequestUsd)} | ${formatUsd(headCost.perRequestUsd)} | ${formatDelta(baseCost?.perRequestUsd, headCost.perRequestUsd)} |`
    );
    if (headMonthly != null) {
      lines.push(
        `| Projected monthly at ${formatCount(monthlyRequests)} requests | ${formatUsd(baseMonthly)} | ${formatUsd(headMonthly)} | ${formatDelta(baseMonthly, headMonthly)} |`
      );
    }
    lines.push('');
  }

  const changedModels = models.filter((model) => model.change !== 'same');
  lines.push('### AI calls in code', '');
  if (!base) {
    lines.push('_Base branch could not be audited, so changes are not shown._', '');
  }
  lines.push('| | Base | This PR | Change |', '| --- | ---: | ---: | ---: |');
  const baseRefs = base ? models.reduce((total, model) => total + model.base, 0) : null;
  const headRefs = models.reduce((total, model) => total + model.head, 0);
  lines.push(
    `| Model references | ${formatCount(baseRefs)} | ${formatCount(headRefs)} | ${formatDelta(baseRefs, headRefs, formatCount)} |`
  );
  const baseTokens = base ? staticPromptTokens(base) : null;
  const headTokens = staticPromptTokens(head);
  lines.push(
    `| Static prompt tokens (rough) | ${formatCount(baseTokens)} | ${formatCount(headTokens)} | ${formatDelta(baseTokens, headTokens, formatCount)} |`
  );
  lines.push('');
  if (base && changedModels.length) {
    lines.push('Model changes:', '');
    for (const model of changedModels) {
      const label = model.change === 'added' ? 'new' : model.change === 'removed' ? 'removed' : `${model.base} → ${model.head} references`;
      lines.push(`- \`${model.modelId}\`: ${label}`);
    }
    lines.push('');
  }

  const warnings = head?.warnings ?? [];
  if (warnings.length) {
    lines.push('<details><summary>Audit warnings</summary>', '');
    for (const warning of warnings) lines.push(`- ${warning}`);
    lines.push('', '</details>', '');
  }

  lines.push(
    '<sub>Estimates use public input/output list rates and exclude provider discounts, caching and tool charges. ' +
      'Source code, prompts and usage rows stay on the runner; only the public price catalog is fetched. ' +
      '[TokenCalc AI](https://tokencalcai.com/tools/ai-project-audit)</sub>'
  );

  return {
    markdown: lines.join('\n'),
    budgetFailed,
    budgetStatus: budget?.status ?? 'not-set',
    headCostUsd: headCost?.costUsd ?? null,
    baseCostUsd: baseCost?.costUsd ?? null,
    headMonthlyUsd: headMonthly,
    baseMonthlyUsd: baseMonthly,
  };
}
