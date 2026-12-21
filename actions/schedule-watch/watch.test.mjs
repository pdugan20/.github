import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  evaluate,
  extractSchedules,
  issueBody,
  issueTitle,
  main,
  marker,
  markerPath,
  parseCron,
  planIssues,
  previousFireTimes,
} from './watch.mjs';

const at = (iso) => new Date(iso);
const HOUR = 3_600_000;
const weekly = [{ cron: '0 10 * * 1', timezone: null }];
const workflow = {
  id: 7,
  name: 'Weekly Dependency Report',
  path: '.github/workflows/weekly-dependency-report.yml',
  state: 'active',
  created_at: '2026-01-01T00:00:00Z',
};
let runNumber = 0;
const run = (event, createdAt, conclusion, extra = {}) => ({
  id: (runNumber += 1),
  run_number: runNumber,
  event,
  head_branch: 'main',
  status: conclusion ? 'completed' : 'in_progress',
  conclusion: conclusion ?? null,
  created_at: createdAt,
  html_url: 'https://github.com/o/r/actions/runs/' + runNumber,
  ...extra,
});
const check = (runs, now, overrides = {}) =>
  evaluate({ workflow: { ...workflow, ...overrides }, schedules: overrides.schedules ?? weekly, runs, now: at(now), graceMs: 3 * HOUR, defaultBranch: 'main' });

test('parses steps, ranges, lists and names', () => {
  const cron = parseCron('7 5-23/6 1,15 jan-mar MON-FRI');
  assert.deepEqual([...cron.hour.values], [5, 11, 17, 23]);
  assert.deepEqual([...cron.day.values], [1, 15]);
  assert.deepEqual([...cron.month.values], [1, 2, 3]);
  assert.deepEqual([...cron.weekday.values], [1, 2, 3, 4, 5]);
  assert.ok(parseCron('0 0 * * 7').weekday.values.has(0));
  assert.throws(() => parseCron('0 0 * *'));
  assert.throws(() => parseCron('61 0 * * *'));
});

test('finds the latest fire times of a weekly schedule', () => {
  assert.deepEqual(previousFireTimes(weekly, at('2026-12-28T13:00:00Z'), 1), [at('2026-12-28T10:00:00Z')]);
  assert.deepEqual(previousFireTimes(weekly, at('2026-12-28T09:59:00Z'), 1), [at('2026-12-21T10:00:00Z')]);
});

test('honors a schedule time zone', () => {
  const fires = previousFireTimes([{ cron: '0 8 * * *', timezone: 'America/Los_Angeles' }], at('2026-12-21T20:00:00Z'), 1);
  assert.deepEqual(fires, [at('2026-12-21T16:00:00Z')]);
  const summer = previousFireTimes([{ cron: '0 8 * * *', timezone: 'America/Los_Angeles' }], at('2026-07-01T20:00:00Z'), 1);
  assert.deepEqual(summer, [at('2026-07-01T15:00:00Z')]);
});

test('matches day of month or day of week when both are set', () => {
  const fires = previousFireTimes([{ cron: '0 0 1 * 1', timezone: null }], at('2026-12-21T12:00:00Z'), 3);
  assert.deepEqual(fires, [at('2026-12-21T00:00:00Z'), at('2026-12-14T00:00:00Z'), at('2026-12-07T00:00:00Z')]);
  const monthly = previousFireTimes([{ cron: '0 9 1 * *', timezone: null }], at('2026-12-21T12:00:00Z'), 1);
  assert.deepEqual(monthly, [at('2026-12-01T09:00:00Z')]);
});

test('reads cron entries and time zones from a workflow file', () => {
  const text = [
    'on:',
    '  schedule:',
    '    # Every Monday',
    '    - cron: "0 10 * * 1" # comment',
    "    - cron: '30 14 * * *'",
    '      timezone: "America/Los_Angeles"',
    '    #- cron: "0 0 * * *"',
    '  workflow_dispatch:',
    'jobs: {}',
  ].join('\n');
  assert.deepEqual(extractSchedules(text), [
    { cron: '0 10 * * 1', timezone: null },
    { cron: '30 14 * * *', timezone: 'America/Los_Angeles' },
  ]);
  assert.deepEqual(extractSchedules('on: push\n'), []);
});

test('reads flow-style schedules and fails on an unreadable one', () => {
  assert.deepEqual(extractSchedules("on: {schedule: [{cron: '0 4 * * *'}], workflow_dispatch: {}}"), [{ cron: '0 4 * * *', timezone: null }]);
  assert.deepEqual(extractSchedules("    - { cron: '0 4 * * *', timezone: 'Europe/London' }"), [{ cron: '0 4 * * *', timezone: 'Europe/London' }]);
  assert.throws(() => extractSchedules('    - cron: ${{ vars.CRON }}x"'), /Could not read the schedule on line 1/);
});

test('a monthly schedule outside the short lookback is still checked', () => {
  const yearly = [{ cron: '0 9 1 1 *', timezone: null }];
  const result = check([run('schedule', '2025-01-01T09:05:00Z', 'success')], '2026-12-21T16:45:00Z', { schedules: yearly });
  assert.equal(result.kind, 'missing');
  assert.deepEqual(result.due, at('2026-01-01T09:00:00Z'));
});

test('a manual success after a failed scheduled run counts as recovery', () => {
  const runs = [
    run('schedule', '2026-12-21T10:04:00Z', 'failure'),
    run('workflow_dispatch', '2026-12-21T16:20:00Z', 'success'),
  ];
  assert.equal(check(runs, '2026-12-21T16:45:00Z').kind, 'ok');
});

test('a failed scheduled run is failing', () => {
  const runs = [
    run('workflow_dispatch', '2026-12-21T16:20:00Z', 'success'),
    run('schedule', '2026-12-28T10:04:00Z', 'failure'),
  ];
  const result = check(runs, '2026-12-28T16:45:00Z');
  assert.equal(result.kind, 'failing');
  assert.equal(result.run.event, 'schedule');
});

test('cancelled runs and runs from other events or branches do not decide health', () => {
  const runs = [
    run('schedule', '2026-12-28T10:04:00Z', 'failure'),
    run('schedule', '2026-12-28T10:30:00Z', 'cancelled'),
    run('schedule', '2026-12-28T10:40:00Z', 'action_required'),
    run('schedule', '2026-12-28T10:50:00Z', null),
    run('workflow_dispatch', '2026-12-28T11:00:00Z', 'success', { head_branch: 'feature' }),
    run('push', '2026-12-28T12:00:00Z', 'success'),
  ];
  assert.equal(check(runs, '2026-12-28T16:45:00Z').kind, 'failing');
});

test('a run that never happened by the due time plus grace is missing', () => {
  const runs = [run('schedule', '2026-12-21T10:04:00Z', 'success')];
  assert.equal(check(runs, '2026-12-28T12:59:00Z').kind, 'ok', 'still inside the grace period');
  const result = check(runs, '2026-12-28T13:01:00Z');
  assert.equal(result.kind, 'missing');
  assert.deepEqual(result.due, at('2026-12-28T10:00:00Z'));
});

test('a manual run does not stand in for a missing scheduled run', () => {
  const runs = [
    run('schedule', '2026-12-21T10:04:00Z', 'success'),
    run('workflow_dispatch', '2026-12-28T11:00:00Z', 'success'),
  ];
  assert.equal(check(runs, '2026-12-28T16:45:00Z').kind, 'missing');
});

test('a workflow that never ran on schedule is missing once it is due', () => {
  assert.equal(check([], '2026-12-28T16:45:00Z').kind, 'missing');
  assert.equal(check([], '2026-12-28T16:45:00Z', { created_at: '2026-12-28T11:00:00Z' }).kind, 'ok', 'added after its due time');
});

test('a frequent schedule may drop one run but not two', () => {
  const schedules = [{ cron: '0 */6 * * *', timezone: null }];
  const runs = [run('schedule', '2026-12-21T06:05:00Z', 'success')];
  assert.equal(check(runs, '2026-12-21T15:30:00Z', { schedules }).kind, 'ok', 'the 12:00 run is missing');
  assert.equal(check(runs, '2026-12-21T21:30:00Z', { schedules }).kind, 'missing', 'the 12:00 and 18:00 runs are missing');
});

test('a disabled workflow has stopped', () => {
  const result = check([], '2026-12-21T16:45:00Z', { state: 'disabled_inactivity' });
  assert.equal(result.kind, 'stopped');
  assert.match(result.reason, /disabled inactivity/);
});

test('plans one issue per workflow and closes recovered ones', () => {
  const failing = { kind: 'failing', workflow: { ...workflow, path: 'a.yml' } };
  const healthy = { kind: 'ok', workflow: { ...workflow, path: 'b.yml' } };
  const missing = { kind: 'missing', workflow: { ...workflow, path: 'c.yml' } };
  const open = [
    { number: 1, body: 'x ' + marker('b.yml') },
    { number: 2, body: marker('c.yml') },
    { number: 3, body: marker('c.yml') },
    { number: 4, body: marker('gone.yml') },
    { number: 5, body: 'no marker' },
  ];
  const actions = planIssues([failing, healthy, missing], open);
  assert.deepEqual(
    actions.map((a) => a.type + ':' + (a.issue?.number ?? a.result.workflow.path)),
    ['open:a.yml', 'close:1', 'update:2', 'retire:4'],
  );
  assert.equal(markerPath(marker('.github/workflows/x.yml')), '.github/workflows/x.yml');
});

test('issue text names the workflow, schedule and run', () => {
  const result = check([run('schedule', '2026-12-28T10:04:00Z', 'failure')], '2026-12-28T16:45:00Z');
  assert.equal(issueTitle(result), 'Scheduled workflow failing: Weekly Dependency Report');
  const body = issueBody(result, { graceHours: 3, workflowUrl: 'https://example.test/wf' });
  assert.match(body, /failed on its latest run/);
  assert.match(body, /.0 10 \* \* 1. \(UTC\)/);
  assert.match(body, /Failed run: \[run \d+\]/);
  assert.ok(body.endsWith(marker(workflow.path)));
});

// --- main() against a fake GitHub API -------------------------------------

function fakeGitHub({ runs, issues = [], file = 'on:\n  schedule:\n    - cron: "0 10 * * 1"\n', paged = false }) {
  const writes = [];
  globalThis.fetch = async (url, options = {}) => {
    const path = url.replace('https://api.github.test/repos/o/r', '');
    const method = options.method ?? 'GET';
    const reply = (data, status = 200, link = null) => ({
      ok: status < 300,
      status,
      headers: new Map(link ? [['link', '<https://api.github.test/repos/o/r' + link + '>; rel="next"']] : []),
      text: async () => JSON.stringify(data),
    });
    if (method !== 'GET') {
      writes.push({ method, path, body: options.body ? JSON.parse(options.body) : null });
      return reply({ number: 99 }, method === 'POST' && path === '/labels' ? 201 : 200);
    }
    if (path === '') return reply({ default_branch: 'main' });
    const ci = { ...workflow, id: 8, name: 'CI', path: '.github/workflows/ci.yml' };
    if (paged && path.startsWith('/actions/workflows?')) {
      return path.includes('page=2') ? reply({ workflows: [workflow] }) : reply({ workflows: [ci] }, 200, '/actions/workflows?per_page=100&page=2');
    }
    if (paged && path.startsWith('/issues?')) {
      if (!path.includes('page=2')) return reply([{ number: 3, title: 'other', body: 'x' }], 200, '/issues?state=open&per_page=100&labels=schedule-watch&page=2');
      const result = check(runs, new Date().toISOString());
      return reply([{ number: 12, title: issueTitle(result), body: issueBody(result, { graceHours: 3, workflowUrl: 'https://github.com/o/r/actions/workflows/weekly-dependency-report.yml' }) }]);
    }
    if (path.startsWith('/actions/workflows?')) {
      return reply({ workflows: [workflow, ci, { ...workflow, id: 9, name: 'Pages', path: 'dynamic/pages/pages-build-deployment' }] });
    }
    if (path.startsWith('/contents/.github/workflows/weekly')) return reply({ content: Buffer.from(file).toString('base64') });
    if (path.startsWith('/contents/.github/workflows/ci.yml')) return reply({ content: Buffer.from('on: push\n').toString('base64') });
    if (path.includes('/runs?') && path.includes('event=schedule')) return reply({ workflow_runs: runs.filter((r) => r.event === 'schedule') });
    if (path.includes('/runs?')) return reply({ workflow_runs: runs.filter((r) => r.event === 'workflow_dispatch') });
    if (path.startsWith('/issues?')) return reply(issues);
    return reply({ message: 'Not Found' }, 404);
  };
  return writes;
}

const env = { GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 't', GITHUB_API_URL: 'https://api.github.test', GITHUB_RUN_ID: '1', WATCH_ASSIGNEES: 'pdugan20' };

test('stays quiet when every scheduled workflow is healthy', async () => {
  const recent = new Date(Date.now() - 60_000).toISOString();
  const writes = fakeGitHub({ runs: [run('schedule', recent, 'success')], file: 'on:\n  schedule:\n    - cron: "*/5 * * * *"\n' });
  const { results } = await main(env);
  assert.equal(results.length, 1, 'only the scheduled workflow is checked');
  assert.deepEqual(writes, []);
});

test('opens one assigned issue for a failing workflow, then leaves it alone', async () => {
  const runs = [run('schedule', new Date(Date.now() - 3600_000).toISOString(), 'failure')];
  let writes = fakeGitHub({ runs });
  await main(env);
  assert.deepEqual(writes.map((w) => w.method + ' ' + w.path), ['POST /labels', 'POST /issues']);
  const created = writes[1].body;
  assert.deepEqual(created.labels, ['schedule-watch']);
  assert.deepEqual(created.assignees, ['pdugan20']);

  writes = fakeGitHub({ runs, issues: [{ number: 12, title: created.title, body: created.body }] });
  await main(env);
  assert.deepEqual(writes, [], 'an unchanged open issue gets no new message');
});

test('comments once and closes the issue when the workflow recovers', async () => {
  const recent = new Date(Date.now() - 60_000).toISOString();
  const writes = fakeGitHub({
    runs: [run('schedule', recent, 'success')],
    file: 'on:\n  schedule:\n    - cron: "*/5 * * * *"\n',
    issues: [{ number: 12, title: 'Scheduled workflow failing: Weekly Dependency Report', body: marker(workflow.path) }],
  });
  await main(env);
  assert.deepEqual(writes.map((w) => w.method + ' ' + w.path), ['PATCH /issues/12', 'POST /issues/12/comments']);
  assert.equal(writes[0].body.state, 'closed');
});

test('follows pagination for workflows and issues', async () => {
  const runs = [run('schedule', new Date(Date.now() - 3600_000).toISOString(), 'failure')];
  const writes = fakeGitHub({ runs, paged: true });
  const { results } = await main(env);
  assert.equal(results.length, 1, 'the scheduled workflow on page two is checked');
  assert.deepEqual(writes.map((w) => w.method + ' ' + w.path), [], 'the open issue on page two is found and left alone');
});

test('does not retry a write after a server error', async () => {
  let posts = 0;
  fakeGitHub({ runs: [] });
  const reads = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    if ((options.method ?? 'GET') === 'GET') return reads(url, options);
    posts += 1;
    return { ok: false, status: 502, headers: new Map(), text: async () => '{"message":"Bad Gateway"}' };
  };
  await assert.rejects(main(env), /502/);
  assert.equal(posts, 1);
});

test('a dry run writes nothing', async () => {
  const writes = fakeGitHub({ runs: [] });
  const { actions } = await main({ ...env, WATCH_DRY_RUN: 'true' });
  assert.equal(actions[0].type, 'open');
  assert.deepEqual(writes, []);
});

test('fails loudly when the GitHub API fails', async () => {
  globalThis.fetch = async () => ({ ok: false, status: 403, headers: new Map(), text: async () => JSON.stringify({ message: 'Resource not accessible by integration' }) });
  await assert.rejects(main(env), /403: Resource not accessible/);
});

test('fails on request through the simulate-failure input', async () => {
  await assert.rejects(main({ ...env, WATCH_SIMULATE_FAILURE: 'true' }), /Simulated failure/);
});

