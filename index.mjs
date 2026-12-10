#!/usr/bin/env node
/**
 * TokenCalc AI cost check for GitHub Actions.
 *
 * mode: cost (default, free) is described below. mode: watch (Pro) runs
 * `tokencalcai watch` on a schedule and keeps one issue up to date with the
 * models the repository calls, commenting when a price or lifecycle notice
 * changes.
 *
 * Runs `tokencalcai audit --json` on the pull request head and on its base
 * commit, compares them, writes a job summary, updates one PR comment, and
 * fails the job when the usage budget is exceeded or cannot be checked.
 * Zero dependencies: Node 18+ built-ins only. Inputs arrive as INPUT_* env
 * variables set by action.yml, never interpolated into a shell.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { COMMENT_MARKER, buildReport, ensureBudget } from './lib/compare.mjs';
import { WATCH_ISSUE_TITLE, WATCH_MARKER, budgetWebhookPayload, buildIssueBody, changeComment, decodeState } from './lib/watch-issue.mjs';

const env = process.env;
const input = (name, fallback = '') => (env[`INPUT_${name}`] ?? '').trim() || fallback;
const workspace = env.GITHUB_WORKSPACE || process.cwd();

const root = input('ROOT', '.');
const usagePath = input('USAGE');
const maxUsd = input('MAX_USD');
const monthlyRequests = Number(input('MONTHLY_REQUESTS', '0'));
const postComment = input('COMMENT', 'true') === 'true';
const failOnBudget = input('FAIL_ON_BUDGET', 'true') === 'true';
const cliVersion = input('CLI_VERSION', 'latest');
const monthlyBudget = input('MONTHLY_BUDGET');
const cliPath = input('CLI_PATH');
const token = input('GITHUB_TOKEN');
const mode = input('MODE', 'cost');
const licenseKey = input('LICENSE_KEY');
const webhookUrl = input('WEBHOOK_URL');
const includeTests = input('INCLUDE_TESTS', 'false') === 'true';
const failOnChanges = input('FAIL_ON_CHANGES', 'false') === 'true';

// Pro secrets reach the CLI only through its environment.
const cliEnv = {
  ...process.env,
  TOKENCALC_CLIENT: 'action',
  ...(licenseKey ? { TOKENCALC_LICENSE_KEY: licenseKey } : {}),
  ...(webhookUrl ? { TOKENCALC_WEBHOOK_URL: webhookUrl } : {}),
};
if (licenseKey) console.log(`::add-mask::${licenseKey}`);
if (webhookUrl) console.log(`::add-mask::${webhookUrl}`);

function log(message) {
  console.log(message);
}

function annotate(level, message) {
  console.log(`::${level}::${message.replace(/\r?\n/g, ' ')}`);
}

function runCli(args, cwd) {
  const command = cliPath ? process.execPath : 'npx';
  const commandArgs = cliPath
    ? [path.resolve(workspace, cliPath), ...args]
    : ['--yes', `tokencalcai@${cliVersion}`, ...args];
  return spawnSync(command, commandArgs, {
    cwd,
    // TOKENCALC_CLIENT lets the CLI tag its catalog request as an Action run (counted anonymously).
    env: cliEnv,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

function runAudit(auditRoot, { withBudget }) {
  const args = ['audit', '--root', auditRoot, '--json'];
  if (usagePath) args.push('--usage', usagePath);
  if (withBudget && maxUsd) args.push('--max-usd', maxUsd);
  const result = runCli(args, auditRoot);
  // A failed budget exits 1 but still prints a full JSON report.
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`tokencalcai audit did not return JSON (exit ${result.status}): ${(result.stderr || result.stdout || '').trim().slice(0, 500)}`);
  }
}

function git(args) {
  return spawnSync('git', ['-C', workspace, ...args], { encoding: 'utf8' });
}

function readEvent() {
  try {
    return env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) : {};
  } catch {
    return {};
  }
}

/** Check out the base commit in a temporary worktree and audit it. */
function auditBase(baseSha) {
  if (!baseSha) return null;
  const dir = path.join(mkdtempSync(path.join(env.RUNNER_TEMP || tmpdir(), 'tokencalc-base-')), 'base');
  try {
    if (git(['cat-file', '-e', `${baseSha}^{commit}`]).status !== 0) {
      git(['fetch', '--no-tags', '--depth=1', 'origin', baseSha]);
    }
    const added = git(['worktree', 'add', '--detach', dir, baseSha]);
    if (added.status !== 0) {
      annotate('warning', `Could not check out base commit ${baseSha.slice(0, 7)}; showing this PR only. ${added.stderr.trim()}`);
      return null;
    }
    return runAudit(path.resolve(dir, root), { withBudget: false });
  } catch (error) {
    annotate('warning', `Base audit failed; showing this PR only. ${error.message}`);
    return null;
  } finally {
    git(['worktree', 'remove', '--force', dir]);
    rmSync(path.dirname(dir), { recursive: true, force: true });
  }
}

async function github(method, url, body) {
  const response = await fetch(url, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'tokencalcai-action',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    throw new Error(`${method} ${new URL(url).pathname} returned ${response.status}`);
  }
  return response.status === 204 ? null : response.json();
}

/** Create the cost comment, or update the one this action posted before. */
async function upsertComment(prNumber, markdown) {
  const api = env.GITHUB_API_URL || 'https://api.github.com';
  const repo = env.GITHUB_REPOSITORY;
  let existing = null;
  for (let page = 1; page <= 10 && !existing; page += 1) {
    const comments = await github('GET', `${api}/repos/${repo}/issues/${prNumber}/comments?per_page=100&page=${page}`);
    existing = comments.find((comment) => comment.body?.includes(COMMENT_MARKER)) ?? null;
    if (comments.length < 100) break;
  }
  if (existing) {
    await github('PATCH', `${api}/repos/${repo}/issues/comments/${existing.id}`, { body: markdown });
    log(`Updated cost comment ${existing.html_url}`);
  } else {
    const created = await github('POST', `${api}/repos/${repo}/issues/${prNumber}/comments`, { body: markdown });
    log(`Posted cost comment ${created.html_url}`);
  }
}

function setOutputs(outputs) {
  if (!env.GITHUB_OUTPUT) return;
  const text = Object.entries(outputs)
    .map(([key, value]) => `${key}=${value ?? ''}`)
    .join('\n');
  appendFileSync(env.GITHUB_OUTPUT, `${text}\n`);
}

/** Pro: post a failed budget check to Slack, Discord or any HTTPS webhook. */
async function sendBudgetAlert(pr, report) {
  const license = runCli(['license'], workspace);
  if (license.status !== 0) {
    annotate('warning', `Budget alerts need TokenCalc AI Pro: ${(license.stderr || license.stdout || '').trim().split('\n').pop()}`);
    return;
  }
  if (!/^https:\/\//.test(webhookUrl)) {
    annotate('warning', 'webhook-url must be an https:// URL; no alert was sent.');
    return;
  }
  try {
    const payload = budgetWebhookPayload(webhookUrl, {
      repository: env.GITHUB_REPOSITORY,
      prNumber: pr?.number,
      prUrl: pr?.html_url,
      status: report.budgetStatus,
      costUsd: report.headCostUsd,
      maxUsd,
    });
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    log('Sent the budget alert to the webhook.');
  } catch (error) {
    annotate('warning', `Could not send the budget alert (${error.message}).`);
  }
}

/** Find the open watch issue this action created, if any. */
async function findWatchIssue() {
  const api = env.GITHUB_API_URL || 'https://api.github.com';
  for (let page = 1; page <= 10; page += 1) {
    const issues = await github('GET', `${api}/repos/${env.GITHUB_REPOSITORY}/issues?state=open&per_page=100&page=${page}`);
    const found = issues.find((issue) => !issue.pull_request && issue.body?.includes(WATCH_MARKER));
    if (found) return found;
    if (issues.length < 100) break;
  }
  return null;
}

/** Pro: scheduled model watch that keeps one issue up to date. */
async function watchMain() {
  if (!licenseKey) throw new Error('mode: watch is a TokenCalc AI Pro feature. Add your license key as a secret and pass it as license-key (https://tokencalcai.com/pro).');
  if (!token) throw new Error('mode: watch needs github-token with issues: write permission.');

  const issue = await findWatchIssue();
  const dir = mkdtempSync(path.join(env.RUNNER_TEMP || tmpdir(), 'tokencalc-watch-'));
  const statePath = path.join(dir, 'watch.json');
  try {
    const previous = issue ? decodeState(issue.body) : null;
    if (previous) writeFileSync(statePath, JSON.stringify(previous));

    const args = ['watch', '--root', path.resolve(workspace, root), '--state', statePath, '--write-state', '--json'];
    if (includeTests) args.push('--include-tests');
    if (usagePath) args.push('--usage', usagePath);
    if (usagePath && monthlyBudget) args.push('--budget-usd', monthlyBudget);
    log(`Checking the models used in ${root}${usagePath ? ' and pricing savings from the usage log' : ''}…`);
    const result = runCli(args, workspace);
    let report;
    try {
      report = JSON.parse(result.stdout);
    } catch {
      throw new Error(`tokencalcai watch failed (exit ${result.status}): ${(result.stderr || result.stdout || '').trim().slice(0, 500)}`);
    }
    if (!existsSync(statePath)) throw new Error('tokencalcai watch did not save a snapshot.');
    const state = JSON.parse(readFileSync(statePath, 'utf8'));

    const api = env.GITHUB_API_URL || 'https://api.github.com';
    const repo = env.GITHUB_REPOSITORY;
    const body = buildIssueBody(report.markdown, state);
    let issueNumber;
    if (issue) {
      await github('PATCH', `${api}/repos/${repo}/issues/${issue.number}`, { body });
      issueNumber = issue.number;
      log(`Updated ${issue.html_url}`);
    } else {
      const created = await github('POST', `${api}/repos/${repo}/issues`, { title: WATCH_ISSUE_TITLE, body });
      issueNumber = created.number;
      log(`Opened ${created.html_url}`);
    }
    const comment = changeComment(report);
    if (comment) await github('POST', `${api}/repos/${repo}/issues/${issueNumber}/comments`, { body: comment });

    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${report.markdown}\n`);
    for (const warning of report.warnings ?? []) annotate('warning', warning);
    setOutputs({ changes: report.alerts ?? 0, 'issue-number': issueNumber });
    if (failOnChanges && report.alerts > 0) process.exitCode = 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  if (mode === 'watch') return watchMain();
  if (mode !== 'cost') throw new Error(`Unknown mode "${mode}". Use cost or watch.`);
  const event = readEvent();
  const pr = event.pull_request;

  log(`Auditing ${root} at the PR head…`);
  const head = ensureBudget(runAudit(path.resolve(workspace, root), { withBudget: true }), maxUsd);

  let base = null;
  if (pr?.base?.sha) {
    log(`Auditing base commit ${pr.base.sha.slice(0, 7)}…`);
    base = auditBase(pr.base.sha);
  }

  const report = buildReport({
    head,
    base,
    monthlyRequests: Number.isFinite(monthlyRequests) && monthlyRequests > 0 ? monthlyRequests : undefined,
    usagePath,
  });

  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${report.markdown}\n`);
  else log(report.markdown);

  setOutputs({
    'budget-status': report.budgetStatus,
    'cost-usd': report.headCostUsd,
    'base-cost-usd': report.baseCostUsd,
    'monthly-usd': report.headMonthlyUsd,
    'base-monthly-usd': report.baseMonthlyUsd,
  });

  if (postComment && pr?.number) {
    if (!token) {
      annotate('warning', 'No github-token available; skipping the PR comment.');
    } else {
      try {
        await upsertComment(pr.number, report.markdown);
      } catch (error) {
        // Fork PRs get a read-only token; the job summary still has the report.
        annotate('warning', `Could not post the PR comment (${error.message}). The report is in the job summary.`);
      }
    }
  }

  if (report.budgetFailed && webhookUrl) {
    await sendBudgetAlert(pr, report);
  }

  if (report.budgetFailed && failOnBudget) {
    const reason = report.budgetStatus === 'exceeded'
      ? 'exceeded the limit'
      : head.budget?.reasonCodes?.includes('cli-without-budget-support')
        ? 'was not enforced: tokencalcai 0.4.0 or later is required for max-usd'
        : 'could not price all usage';
    annotate('error', `AI usage budget check ${reason}.`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  annotate('error', error.message);
  process.exitCode = 1;
});
