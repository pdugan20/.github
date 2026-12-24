# .github

Default community health files for pdugan20 repositories. GitHub uses each file
here for any repository that doesn't have its own version.

- [Security policy](SECURITY.md)

## Workflow hygiene

[.github/workflows/hygiene.yml](.github/workflows/hygiene.yml) is a reusable
workflow that runs actionlint, zizmor (medium severity and above), and Gitleaks
over the commits a pull request or push adds. Call it from each repository,
pinned to a commit SHA:

```yaml
name: Hygiene

on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  hygiene:
    uses: pdugan20/.github/.github/workflows/hygiene.yml@<sha> # v1.6.0
```

Private repositories pay for runner minutes, and this job usually finishes in
seconds. They can run it on GitHub's cheaper single-CPU runner:

```yaml
    with:
      runner: ubuntu-slim
```

It also runs the
[project skills check](https://github.com/pdugan20/agent-tooling/tree/main/actions/project-skills).
That fails when a skill in `skills-lock.json` or `.claude/skills` is missing, or when a pull
request makes a Codex skill list longer than the 40,000 characters Codex allows. It notes
when a repository has no skill and plugin list or uses a stack its list doesn't cover.

Record exceptions in the calling repository's `.github/zizmor.yml` or
`.gitleaks.toml` with a reason, rather than weakening this workflow.

## Schedule watch

[actions/schedule-watch](actions/schedule-watch/action.yml) watches every
scheduled workflow in the repository that calls it. It keeps one issue labelled
`schedule-watch` per workflow that:

- failed on its latest scheduled or manual run on the default branch,
- has no scheduled run since it was due, after a grace period of three hours
  (a schedule that fires more than once a day may drop one run first), or
- was disabled, for example by GitHub after 60 days of repository inactivity.

It edits that issue quietly while the problem lasts, then comments and closes it
when the workflow runs on schedule and succeeds again. It writes nothing while
everything is healthy. Each run also checks in to the `github-schedule-watch`
cron monitor in Sentry, which emails when a repository's watch fails or misses
its daily check-in.

Call it once a day from each repository with scheduled workflows:

```yaml
name: Schedule watch

on:
  schedule:
    - cron: '45 16 * * *'
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: schedule-watch
  cancel-in-progress: false

jobs:
  watch:
    name: Check scheduled workflows
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      actions: read
      contents: read
      issues: write
    steps:
      - uses: pdugan20/.github/actions/schedule-watch@28d9633619de37bbf1f9e3218b9b4e010958d57e # v1.2.0
        with:
          assignees: pdugan20
          sentry-dsn: <DSN of the github-schedule-watch Sentry project>
```

A repository whose rules forbid a DSN in source can pass
`${{ vars.SCHEDULE_WATCH_SENTRY_DSN || 'unset-SCHEDULE_WATCH_SENTRY_DSN' }}`
instead. If the variable is missing, the fallback makes the check-in fail and
the run turns red, so the check-in is never skipped without notice.

Keep the 16:45 UTC schedule, which the Sentry monitor expects. Its check-in
margin is 23 hours because scheduled runs in personal repositories start late.
Between November 20 and December 21, 2026, they started a median of 2 to 8 hours
and at most 22 hours after their cron time, while `nxt-up` runs started within
40 minutes. Set `grace-hours: 26` in personal repositories and keep the default
of 3 in `nxt-up` repositories.

Leave a workflow unwatched with the `ignore` input. Inputs `dry-run` and
`simulate-failure` help test a change. Run the unit tests with
`node --test actions/schedule-watch/watch.test.mjs`.
