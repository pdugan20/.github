// Schedule watch: one issue per scheduled workflow that fails or stops running.
//
// Reads this repository's workflows through the GitHub REST API with the job's
// own token, so it needs actions: read, contents: read and issues: write and no
// other credential. Uses only Node built-ins.

import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const LABEL = 'schedule-watch';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LOOKBACK_DAYS = 62;
const LONG_LOOKBACK_DAYS = 400;
const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);
const RUNS_PER_EVENT = 20;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

// ---------------------------------------------------------------------------
// Cron parsing (POSIX five-field syntax, as GitHub Actions uses it)
// ---------------------------------------------------------------------------

function parseValue(text, names, offset) {
  const lower = text.toLowerCase();
  if (names) {
    const index = names.indexOf(lower);
    if (index !== -1) return index + offset;
  }
  if (!/^\d+$/.test(text)) throw new Error('Unsupported cron value: ' + text);
  return Number(text);
}

function parseField(text, min, max, names = null, offset = 0) {
  const values = new Set();
  let any = false;
  for (const part of text.split(',')) {
    const [range, stepText] = part.split('/');
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error('Bad cron step: ' + part);
    let start;
    let end;
    if (range === '*') {
      start = min;
      end = max;
      if (stepText === undefined) any = true;
    } else if (range.includes('-')) {
      const [a, b] = range.split('-');
      start = parseValue(a, names, offset);
      end = parseValue(b, names, offset);
    } else {
      start = parseValue(range, names, offset);
      end = stepText === undefined ? start : max;
    }
    if (start < min || end > max || start > end) throw new Error('Cron value out of range: ' + part);
    for (let v = start; v <= end; v += step) values.add(v);
  }
  return { any, values };
}

export function parseCron(expression) {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error('Expected five cron fields: ' + expression);
  const weekday = parseField(fields[4], 0, 7, DAYS, 0);
  if (weekday.values.has(7)) weekday.values.add(0);
  return {
    minute: parseField(fields[0], 0, 59),
    hour: parseField(fields[1], 0, 23),
    day: parseField(fields[2], 1, 31),
    month: parseField(fields[3], 1, 12, MONTHS, 1),
    weekday,
  };
}

const formatters = new Map();

function localParts(date, timeZone) {
  if (!timeZone || timeZone === 'UTC' || timeZone === 'Etc/UTC') {
    return {
      minute: date.getUTCMinutes(),
      hour: date.getUTCHours(),
      day: date.getUTCDate(),
      month: date.getUTCMonth() + 1,
      weekday: date.getUTCDay(),
    };
  }
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
    });
    formatters.set(timeZone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    minute: Number(parts.minute),
    hour: Number(parts.hour),
    day: Number(parts.day),
    month: Number(parts.month),
    weekday: DAYS.indexOf(parts.weekday.toLowerCase()),
  };
}

export function cronMatches(cron, date, timeZone) {
  const t = localParts(date, timeZone);
  if (!cron.minute.values.has(t.minute) || !cron.hour.values.has(t.hour)) return false;
  if (!cron.month.values.has(t.month)) return false;
  const dayOk = cron.day.values.has(t.day);
  const weekdayOk = cron.weekday.values.has(t.weekday);
  if (cron.day.any && cron.weekday.any) return true;
  if (cron.day.any) return weekdayOk;
  if (cron.weekday.any) return dayOk;
  return dayOk || weekdayOk;
}

// The latest `count` fire times at or before `before`, newest first.
export function previousFireTimes(schedules, before, count, lookbackDays = LOOKBACK_DAYS) {
  const parsed = schedules.map((s) => ({ cron: parseCron(s.cron), timeZone: s.timezone }));
  const found = [];
  let t = Math.floor(before.getTime() / MINUTE) * MINUTE;
  const stop = t - lookbackDays * DAY;
  for (; t >= stop && found.length < count; t -= MINUTE) {
    const date = new Date(t);
    if (parsed.some((p) => cronMatches(p.cron, date, p.timeZone))) found.push(date);
  }
  return found;
}

// Reads the cron entries of a workflow file without a YAML parser. Schedules
// are "- cron: '...'" list items, optionally followed by a "timezone:" key in
// the same item, or flow-style "{ cron: '...', timezone: '...' }" maps. Any
// other line with a cron key throws, so an unreadable schedule fails the watch
// instead of looking unscheduled.
export function extractSchedules(text) {
  const schedules = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*#/.test(lines[i]) || !/\bcron\s*:/.test(lines[i])) continue;
    const flow = [...lines[i].matchAll(/\{\s*cron:\s*(['"])([^'"]+)\1\s*(?:,\s*timezone:\s*(['"]?)([^'",}\s]+)\3\s*)?\}/g)];
    if (flow.length > 0) {
      for (const m of flow) schedules.push({ cron: m[2].trim(), timezone: m[4] ?? null });
      continue;
    }
    const match = lines[i].match(/^(\s*)-\s*cron:\s*(['"]?)([^'"#]+?)\2\s*(#.*)?$/);
    if (!match) throw new Error('Could not read the schedule on line ' + (i + 1) + ': ' + lines[i].trim());
    const entry = { cron: match[3].trim(), timezone: null };
    const indent = match[1].length;
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j];
      if (!next.trim() || next.trim().startsWith('#')) continue;
      const nextIndent = next.match(/^\s*/)[0].length;
      if (nextIndent <= indent) break;
      const tz = next.match(/^\s*timezone:\s*(['"]?)([^'"#\s]+)\1/);
      if (tz) entry.timezone = tz[2];
    }
    schedules.push(entry);
  }
  return schedules;
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

const time = (value) => new Date(value).getTime();
const newestFirst = (a, b) => time(b.created_at) - time(a.created_at);

// Decides whether one scheduled workflow is healthy. `runs` holds its recent
// scheduled runs and its manual runs on the default branch.
export function evaluate({ workflow, schedules, runs, now, graceMs, defaultBranch }) {
  const base = { workflow, schedules };
  if (workflow.state !== 'active') {
    return { ...base, kind: 'stopped', reason: 'GitHub shows the workflow as ' + workflow.state.replaceAll('_', ' ') + ', so its schedule does not run.' };
  }

  const relevant = runs
    .filter((r) => r.event === 'schedule' || (r.event === 'workflow_dispatch' && r.head_branch === defaultBranch))
    .sort(newestFirst);
  const lastScheduled = relevant.find((r) => r.event === 'schedule') ?? null;
  // Only a success or a failure decides health. Cancelled, skipped and other
  // conclusions neither raise nor clear an alert.
  const latestCompleted = relevant.find(
    (r) => r.status === 'completed' && (r.conclusion === 'success' || FAILED.has(r.conclusion)),
  ) ?? null;

  if (latestCompleted && FAILED.has(latestCompleted.conclusion)) {
    return { ...base, kind: 'failing', run: latestCompleted, lastScheduled };
  }

  const cutoff = new Date(now.getTime() - graceMs);
  let fires = previousFireTimes(schedules, cutoff, 2);
  if (fires.length < 2) fires = previousFireTimes(schedules, cutoff, 2, LONG_LOOKBACK_DAYS);
  if (fires.length === 0) return { ...base, kind: 'ok', lastScheduled, latestCompleted };
  // A schedule that fires more than once a day may drop one run without an
  // alert. GitHub drops scheduled runs now and then under load.
  const frequent = fires.length === 2 && fires[0] - fires[1] < DAY;
  const due = frequent ? fires[1] : fires[0];
  const knownSince = time(workflow.created_at);
  const ranSinceDue = lastScheduled && time(lastScheduled.created_at) >= due.getTime() - 5 * MINUTE;
  if (!ranSinceDue && knownSince < due.getTime()) {
    return { ...base, kind: 'missing', due, lastScheduled, latestCompleted };
  }
  return { ...base, kind: 'ok', lastScheduled, latestCompleted };
}

// ---------------------------------------------------------------------------
// Issue text
// ---------------------------------------------------------------------------

export const marker = (path) => '<!-- schedule-watch: ' + path + ' -->';

export function markerPath(body) {
  const match = (body ?? '').match(/<!-- schedule-watch: (\S+) -->/);
  return match ? match[1] : null;
}

const iso = (value) => new Date(value).toISOString().replace('.000Z', 'Z');

function runLine(label, run) {
  if (!run) return '- ' + label + ': none on record';
  const state = run.status === 'completed' ? run.conclusion : run.status;
  return '- ' + label + ': [run ' + run.run_number + '](' + run.html_url + ') started ' + iso(run.created_at) + ' (' + run.event + ', ' + state + ')';
}

export function issueTitle(result) {
  const name = result.workflow.name;
  return result.kind === 'failing'
    ? 'Scheduled workflow failing: ' + name
    : 'Scheduled workflow stopped running: ' + name;
}

export function issueBody(result, { graceHours, workflowUrl }) {
  const { workflow, schedules } = result;
  const lines = [];
  const link = '[' + workflow.name + '](' + workflowUrl + ')';
  if (result.kind === 'failing') {
    lines.push(link + ' failed on its latest run.');
  } else if (result.kind === 'stopped') {
    lines.push(link + ' is not running on its schedule. ' + result.reason);
  } else {
    lines.push(link + ' should have run by ' + iso(result.due) + ' and has no scheduled run since then (' + graceHours + '-hour grace period).');
  }
  lines.push('');
  const scheduleText = schedules
    .map((s) => '`' + s.cron + '`' + (s.timezone ? ' (' + s.timezone + ')' : ' (UTC)'))
    .join(', ');
  lines.push('- Workflow file: `' + workflow.path + '`');
  lines.push('- Schedule: ' + scheduleText);
  if (result.kind === 'failing') lines.push(runLine('Failed run', result.run));
  lines.push(runLine('Latest scheduled run', result.lastScheduled));
  lines.push('');
  lines.push('The schedule watch keeps this one issue current and closes it when the workflow succeeds again and runs on schedule. A manual run that succeeds also clears a failure. To stop watching this workflow, add its file name to the `ignore` input of the schedule watch workflow.');
  lines.push('');
  lines.push(marker(workflow.path));
  return lines.join('\n');
}

// Plans issue writes from the current results and the open watch issues.
export function planIssues(results, openIssues) {
  const byPath = new Map();
  for (const issue of openIssues) {
    const path = markerPath(issue.body);
    if (path && !byPath.has(path)) byPath.set(path, issue);
  }
  const actions = [];
  const seen = new Set();
  for (const result of results) {
    const path = result.workflow.path;
    seen.add(path);
    const issue = byPath.get(path);
    if (result.kind === 'ok') {
      if (issue) actions.push({ type: 'close', issue, result });
    } else if (!issue) {
      actions.push({ type: 'open', result });
    } else {
      actions.push({ type: 'update', issue, result });
    }
  }
  for (const [path, issue] of byPath) {
    if (!seen.has(path)) actions.push({ type: 'retire', issue, path });
  }
  return actions;
}

// ---------------------------------------------------------------------------
// GitHub API
// ---------------------------------------------------------------------------

function client({ token, apiUrl, repository }) {
  let calls = 0;
  async function request(method, path, body) {
    calls += 1;
    const url = path.startsWith('http') ? path : apiUrl + '/repos/' + repository + path;
    for (let attempt = 1; ; attempt += 1) {
      const response = await fetch(url, {
        method,
        headers: {
          accept: 'application/vnd.github+json',
          authorization: 'Bearer ' + token,
          'x-github-api-version': '2022-11-28',
          'user-agent': 'pdugan20-schedule-watch',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      // Only reads are retried. A retried write after an ambiguous error could
      // open a second issue.
      if (method === 'GET' && response.status >= 500 && attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
        continue;
      }
      const text = await response.text();
      const data = text ? JSON.parse(text) : null;
      if (!response.ok) {
        const error = new Error(method + ' ' + path + ' returned ' + response.status + ': ' + (data?.message ?? text));
        error.status = response.status;
        throw error;
      }
      return { data, next: nextLink(response.headers?.get?.('link')) };
    }
  }
  async function call(method, path, body) {
    return (await request(method, path, body)).data;
  }
  // Follows Link headers. `pick` extracts the list from each page.
  async function all(path, pick = (data) => data) {
    const items = [];
    let next = path;
    for (let page = 0; next; page += 1) {
      if (page >= 20) throw new Error('Too many pages for ' + path);
      const result = await request('GET', next);
      items.push(...pick(result.data));
      next = result.next;
    }
    return items;
  }
  return { request: call, all, calls: () => calls };
}

function nextLink(header) {
  const match = (header ?? '').match(/<([^>]+)>;\s*rel="next"/);
  return match ? match[1] : null;
}

async function loadResults(api, { repository, defaultBranch, now, graceMs, ignore, selfPath }) {
  const results = [];
  const workflows = await api.all('/actions/workflows?per_page=100', (data) => data.workflows);
  for (const workflow of workflows) {
    if (!workflow.path.startsWith('.github/workflows/')) continue;
    const fileName = workflow.path.split('/').pop();
    if (ignore.has(fileName) || ignore.has(workflow.path)) continue;
    let content;
    try {
      const file = await api.request('GET', '/contents/' + encodeURI(workflow.path) + '?ref=' + encodeURIComponent(defaultBranch));
      content = Buffer.from(file.content, 'base64').toString('utf8');
    } catch (error) {
      if (error.status === 404) continue; // Deleted from the default branch.
      throw error;
    }
    let schedules;
    try {
      schedules = extractSchedules(content);
    } catch (error) {
      throw new Error(workflow.path + ': ' + error.message);
    }
    if (schedules.length === 0) continue;
    const query = (extra) => '/actions/workflows/' + workflow.id + '/runs?per_page=' + RUNS_PER_EVENT + '&exclude_pull_requests=true&' + extra;
    const scheduled = await api.request('GET', query('event=schedule'));
    const manual = await api.request('GET', query('event=workflow_dispatch&branch=' + encodeURIComponent(defaultBranch)));
    const runs = [...scheduled.workflow_runs, ...manual.workflow_runs]
      .filter((r) => String(r.id) !== process.env.GITHUB_RUN_ID);
    const result = evaluate({ workflow, schedules, runs, now, graceMs, defaultBranch });
    result.isSelf = workflow.path === selfPath;
    results.push(result);
  }
  return results;
}

async function ensureLabel(api) {
  try {
    await api.request('POST', '/labels', {
      name: LABEL,
      color: 'D93F0B',
      description: 'Kept current by the schedule watch',
    });
  } catch (error) {
    if (error.status !== 422) throw error; // 422: the label already exists.
  }
}

function summaryRow(result) {
  const last = result.lastScheduled ? iso(result.lastScheduled.created_at) : 'none';
  const status = { ok: 'healthy', failing: 'failing', missing: 'missed its schedule', stopped: 'stopped' }[result.kind];
  return '| ' + result.workflow.name + ' | `' + result.schedules.map((s) => s.cron).join('`, `') + '` | ' + last + ' | ' + status + ' |';
}

export async function main(env = process.env) {
  if (env.WATCH_SIMULATE_FAILURE === 'true') {
    throw new Error('Simulated failure requested through the simulate-failure input.');
  }
  const repository = env.GITHUB_REPOSITORY;
  const api = client({
    token: env.GITHUB_TOKEN,
    apiUrl: env.GITHUB_API_URL || 'https://api.github.com',
    repository,
  });
  const graceHours = Number(env.WATCH_GRACE_HOURS || '3');
  if (!Number.isFinite(graceHours) || graceHours < 0) throw new Error('grace-hours must be a non-negative number');
  const ignore = new Set((env.WATCH_IGNORE || '').split(/[\s,]+/).filter(Boolean));
  const assignees = (env.WATCH_ASSIGNEES || '').split(/[\s,]+/).filter(Boolean);
  const dryRun = env.WATCH_DRY_RUN === 'true';
  const selfPath = (env.GITHUB_WORKFLOW_REF || '').replace(/^[^/]+\/[^/]+\//, '').replace(/@.*$/, '');
  const repo = await api.request('GET', '');
  const defaultBranch = repo.default_branch;
  const now = new Date();

  const results = await loadResults(api, {
    repository,
    defaultBranch,
    now,
    graceMs: graceHours * HOUR,
    ignore,
    selfPath,
  });
  const openIssues = await api.all('/issues?state=open&per_page=100&labels=' + LABEL);
  const actions = planIssues(results, openIssues.filter((i) => !i.pull_request));

  const serverUrl = env.GITHUB_SERVER_URL || 'https://github.com';
  const workflowUrl = (path) => serverUrl + '/' + repository + '/actions/workflows/' + path.split('/').pop();
  const runUrl = serverUrl + '/' + repository + '/actions/runs/' + env.GITHUB_RUN_ID;
  const log = [];
  if (!dryRun && actions.some((a) => a.type === 'open')) await ensureLabel(api);
  for (const action of actions) {
    if (action.type === 'open' || action.type === 'update') {
      const title = issueTitle(action.result);
      const body = issueBody(action.result, { graceHours, workflowUrl: workflowUrl(action.result.workflow.path) });
      if (action.type === 'open') {
        log.push('Open: ' + title);
        if (!dryRun) {
          const created = await api.request('POST', '/issues', { title, body, labels: [LABEL], ...(assignees.length ? { assignees } : {}) });
          log[log.length - 1] += ' (#' + created.number + ')';
        }
      } else if (action.issue.title !== title || action.issue.body !== body) {
        // An edit sends no notification, so the issue stays one message.
        log.push('Update #' + action.issue.number + ': ' + title);
        if (!dryRun) await api.request('PATCH', '/issues/' + action.issue.number, { title, body });
      } else {
        log.push('Unchanged #' + action.issue.number + ': ' + title);
      }
    } else {
      const reason = action.type === 'close'
        ? 'Recovered. [' + action.result.workflow.name + '](' + workflowUrl(action.result.workflow.path) + ') is running on schedule and its latest run succeeded. Checked by [this run](' + runUrl + ').'
        : 'Closing: `' + action.path + '` no longer has a watched schedule on the default branch. Checked by [this run](' + runUrl + ').';
      log.push('Close #' + action.issue.number + ' (' + action.type + ')');
      if (!dryRun) {
        // Close first: if the comment then fails, no later run repeats it.
        await api.request('PATCH', '/issues/' + action.issue.number, { state: 'closed', state_reason: 'completed' });
        await api.request('POST', '/issues/' + action.issue.number + '/comments', { body: reason });
      }
    }
  }

  const problems = results.filter((r) => r.kind !== 'ok');
  const summary = [
    '## Schedule watch' + (dryRun ? ' (dry run)' : ''),
    '',
    results.length + (results.length === 1 ? ' scheduled workflow' : ' scheduled workflows') + ' checked, ' + problems.length + ' need attention. Grace period ' + graceHours + ' hours. ' + api.calls() + ' API calls.',
    '',
    '| Workflow | Schedule | Latest scheduled run | Status |',
    '| --- | --- | --- | --- |',
    ...results.map(summaryRow),
    '',
    ...(log.length ? ['### Issue changes', '', ...log.map((l) => '- ' + l)] : ['No issue changes.']),
    '',
  ].join('\n');
  console.log(summary);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary + '\n');
  return { results, actions };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error('::error::Schedule watch failed: ' + error.message);
    process.exitCode = 1;
  });
}

