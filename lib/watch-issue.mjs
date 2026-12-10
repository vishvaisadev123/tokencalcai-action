/**
 * Pure helpers for the Pro model watch mode: keep the previous snapshot inside
 * the watch issue body (as a hidden, base64-encoded comment) so the action
 * needs no storage of its own. The snapshot holds public catalog prices and
 * model IDs only.
 */

export const WATCH_MARKER = '<!-- tokencalc-model-watch -->';
export const WATCH_ISSUE_TITLE = 'TokenCalc AI model watch';
const STATE_PREFIX = '<!-- tokencalc-watch-state:';
const STATE_SUFFIX = ' -->';
const MAX_STATE_BYTES = 60_000;

export function encodeState(state) {
  return Buffer.from(JSON.stringify(state), 'utf8').toString('base64');
}

/** Previous snapshot from an issue body, or null. */
export function decodeState(body) {
  if (typeof body !== 'string') return null;
  const start = body.indexOf(STATE_PREFIX);
  if (start < 0) return null;
  const end = body.indexOf(STATE_SUFFIX, start + STATE_PREFIX.length);
  if (end < 0) return null;
  const encoded = body.slice(start + STATE_PREFIX.length, end).trim();
  if (!encoded || encoded.length > MAX_STATE_BYTES * 2) return null;
  try {
    const state = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    return state && typeof state === 'object' && Array.isArray(state.models) ? state : null;
  } catch {
    return null;
  }
}

/** Issue body: the CLI's markdown report plus the hidden snapshot. */
export function buildIssueBody(markdown, state) {
  const encoded = encodeState(state);
  const stateBlock = encoded.length <= MAX_STATE_BYTES * 2 ? `\n${STATE_PREFIX}${encoded}${STATE_SUFFIX}` : '';
  return `${WATCH_MARKER}\n${markdown}\n\n_This issue is updated by [TokenCalc AI Pro](https://tokencalcai.com/pro). Close it to stop notifications; the next run opens a new one._${stateBlock}\n`;
}

/** Comment posted when something changed, so issue subscribers get notified. */
export function changeComment(report) {
  const changes = report.baseline
    ? []
    : (report.changes ?? []).filter((change) => change.type !== 'model-added' && change.type !== 'model-removed');
  const spendAlerts = (report.spend?.alerts ?? []).map((alert) => alert.text).filter((text) => typeof text === 'string');
  if (changes.length === 0 && spendAlerts.length === 0) return null;
  const parts = [];
  if (changes.length) {
    const lines = report.markdown?.split('\n') ?? [];
    // The CLI markdown lists changes as bullets right after the heading block.
    const bullets = lines.filter((line) => line.startsWith('- ')).slice(0, changes.length);
    parts.push(`**${changes.length} change(s) to models this repository uses:**`, '', ...bullets);
  }
  if (spendAlerts.length) {
    if (parts.length) parts.push('');
    parts.push('**AI spend alerts:**', '', ...spendAlerts.map((text) => `- ${text}`));
  }
  return parts.join('\n');
}

/** Slack, Discord or generic JSON body for a failed PR budget check. */
export function budgetWebhookPayload(url, { repository, prNumber, prUrl, status, costUsd, maxUsd }) {
  const where = prNumber ? `PR #${prNumber}` : 'this run';
  const reason = status === 'exceeded' ? `estimated $${costUsd ?? '?'} is over the $${maxUsd} limit` : 'usage could not all be priced';
  const text = `TokenCalc AI budget check failed on ${repository ?? 'a repository'} ${where}: ${reason}.${prUrl ? ` ${prUrl}` : ''}`;
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    host = '';
  }
  if (host === 'hooks.slack.com') return { text };
  if (host === 'discord.com' || host === 'discordapp.com') return { content: text };
  return { text, repository: repository ?? null, prNumber: prNumber ?? null, status, costUsd: costUsd ?? null, maxUsd };
}
