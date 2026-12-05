#!/usr/bin/env node
/**
 * TokenCalc AI cost check for GitHub Actions.
 *
 * Runs `tokencalcai audit --json` on the pull request head and on its base
 * commit, compares them, writes a job summary, updates one PR comment, and
 * fails the job when the usage budget is exceeded or cannot be checked.
 * Zero dependencies: Node 18+ built-ins only. Inputs arrive as INPUT_* env
 * variables set by action.yml, never interpolated into a shell.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { COMMENT_MARKER, buildReport, ensureBudget } from './lib/compare.mjs';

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
const cliPath = input('CLI_PATH');
const token = input('GITHUB_TOKEN');

function log(message) {
  console.log(message);
}

function annotate(level, message) {
  console.log(`::${level}::${message.replace(/\r?\n/g, ' ')}`);
}

function runAudit(auditRoot, { withBudget }) {
  const args = ['audit', '--root', auditRoot, '--json'];
  if (usagePath) args.push('--usage', usagePath);
  if (withBudget && maxUsd) args.push('--max-usd', maxUsd);

  const command = cliPath ? process.execPath : 'npx';
  const commandArgs = cliPath
    ? [path.resolve(workspace, cliPath), ...args]
    : ['--yes', `tokencalcai@${cliVersion}`, ...args];

  const result = spawnSync(command, commandArgs, {
    cwd: auditRoot,
    // Lets the CLI tag its catalog request as an Action run (counted anonymously).
    env: { ...process.env, TOKENCALC_CLIENT: 'action' },
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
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

async function main() {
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
