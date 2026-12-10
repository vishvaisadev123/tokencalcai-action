# TokenCalc AI Cost Check (GitHub Action)

Comments the AI API cost change on every pull request and fails CI when a
representative workload goes over budget.

On each pull request it runs [`tokencalcai audit`](https://tokencalcai.com/tools/ai-project-audit)
on the PR and on its base commit, then posts one comment (updated on every
push) with:

- **Budget result:** pass, over the limit, or incomplete. Incomplete means
  missing, invalid, truncated or unpriced usage, and it fails closed.
- **Usage fixture cost:** base vs this PR, cost per request, and an optional
  monthly projection.
- **AI calls in code:** model references added, removed or changed, and the
  rough size of static prompts.

Source code, prompts and usage rows stay on the runner. The only network call
is to the public TokenCalc AI price catalog (and the GitHub API for the comment). That request's User-Agent carries the CLI version, command and an
`action` tag so TokenCalc can count runs; no repository, IP or identifier is
stored. Set `DO_NOT_TRACK: '1'` in the job's `env` to opt out.

## Usage

```yaml
name: AI cost check
on: pull_request

permissions:
  contents: read
  pull-requests: write

jobs:
  ai-cost:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      - uses: vishvaisadev123/tokencalcai-action@v1
        with:
          usage: fixtures/ai-usage.jsonl
          max-usd: '0.50'
          monthly-requests: '50000'
```

The usage fixture is a small JSON or JSONL file of representative requests
with model names and token counts only. Leave the prompt text out:

```jsonl
{"model":"claude-sonnet-5-5","input_tokens":18000,"output_tokens":1200}
{"model":"gpt-5.5","input_tokens":12000,"output_tokens":800}
```

When a PR changes prompts, context size or model choice, update the fixture
in the same PR. The comment then shows the cost change, and the budget catches
regressions.

## Pro: model watch and alerts

[TokenCalc AI Pro](https://tokencalcai.com/pro) adds two features on top of
the free cost check:

- **Model watch.** A scheduled run finds the models your code calls and keeps
  one issue up to date with their prices and lifecycle notices. When a price
  changes, a model is retired, or a provider announces a deprecation, the
  action comments on the issue so its subscribers are notified.
- **Webhook alerts.** Watch changes, and failed PR budget checks, go to Slack,
  Discord or any HTTPS webhook.

Add your license key as the repository secret `TOKENCALC_LICENSE_KEY`, and
optionally a webhook URL as `TOKENCALC_WEBHOOK_URL`:

```yaml
name: AI model watch
on:
  schedule:
    - cron: '0 6 * * 1'   # every Monday
  workflow_dispatch:

permissions:
  contents: read
  issues: write

jobs:
  watch:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      - uses: vishvaisadev123/tokencalcai-action@v1
        with:
          mode: watch
          license-key: ${{ secrets.TOKENCALC_LICENSE_KEY }}
          webhook-url: ${{ secrets.TOKENCALC_WEBHOOK_URL }}
          usage: logs/ai-usage.jsonl   # optional: spend monitor + weekly savings plan
          monthly-budget: '500'        # optional: alert near or over $500/month
```

The first run saves a baseline; later runs report changes against it. The
snapshot lives in a hidden comment inside the issue and holds only public
catalog prices and model IDs. Close the issue to reset the baseline.

For budget alerts in the PR workflow, add the same two inputs to the cost
check. The license key is sent only to the TokenCalc AI license endpoint; if
that endpoint is unreachable, Pro features keep running.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `root` | `.` | Project directory to audit. |
| `usage` | | Usage log path, relative to `root`. Cost mode: the budget fixture. Watch mode (Pro): adds a spend monitor (monthly run rate, change since last week, daily spikes, cost by feature) and a weekly token savings plan to the issue and webhook. |
| `monthly-budget` | | Watch mode (Pro) with `usage`: monthly budget in US dollars. Alerts at 80% and when the run rate passes it. |
| `max-usd` | | Fail when the fixture's estimated cost exceeds this. Requires `usage`. |
| `monthly-requests` | | Project the fixture's per-request cost to this monthly volume. |
| `comment` | `true` | Post or update the PR comment. |
| `fail-on-budget` | `true` | Fail the job on an exceeded or incomplete budget. |
| `cli-version` | `latest` | `tokencalcai` npm version. |
| `cli-path` | | Run a local `bin/cli.mjs` instead of npm (testing). |
| `github-token` | `github.token` | Token for the comment; needs `pull-requests: write` (cost) or `issues: write` (watch). |
| `mode` | `cost` | `cost` for the PR check, `watch` for the Pro model watch. |
| `license-key` | | Pro license key, from a secret. |
| `webhook-url` | | Pro: Slack, Discord or HTTPS webhook, from a secret. |
| `include-tests` | `false` | Watch: also scan test, docs and example files. |
| `fail-on-changes` | `false` | Watch: fail the job when a watched model changes. |

Outputs: `budget-status`, `cost-usd`, `base-cost-usd`, `monthly-usd`,
`base-monthly-usd`; in watch mode, `changes` and `issue-number`.

On pull requests from forks the token is read-only. The comment is skipped
with a warning, and the full report is still in the job summary.

## Limits

Estimates use public input/output list rates. They exclude provider discounts,
prompt caching, tool and multimodal charges. The monthly figure is a straight
projection of the fixture's average request, not a forecast of your invoice.
Static prompt sizes are character-based estimates, not tokenizer counts.

## Requirements

- A Linux, macOS or Windows runner with Node.js 18 or later (`actions/setup-node`).
- `mode: watch` and webhook alerts need the `tokencalcai` CLI 0.7.0 or later; the weekly savings plan (`usage` in watch mode) needs 0.8.0 or later; the spend monitor and `monthly-budget` need 0.9.0 or later.
- `max-usd` needs the [`tokencalcai`](https://www.npmjs.com/package/tokencalcai) CLI 0.4.0 or later. With an older CLI the check fails with "Budget not enforced" instead of passing silently.

## Development

```bash
node --test
```

The CLI and the price catalog live at [tokencalcai.com](https://tokencalcai.com).
Licensed under Apache-2.0.
