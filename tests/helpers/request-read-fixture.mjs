// Runs the real server modules against an in-memory PostgREST double that records
// every request. No remote client is ever created.
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { runInThisContext } from 'node:vm';
import ts from 'typescript';

const external = createRequire(import.meta.url);
const RealDate = Date;
const compiled = new Map();

function splitTop(text) {
  const parts = []; let depth = 0, current = '';
  for (const char of text) {
    if (char === '(') depth++; if (char === ')') depth--;
    if (char === ',' && depth === 0) { parts.push(current); current = ''; } else current += char;
  }
  return current ? [...parts, current] : parts;
}

/** tables: name -> rows. rpc: name -> (args) => data. fail(call) -> falsy | error object. */
export function createDatabase({ tables = {}, rpc = {}, fail = () => null, latency = () => 0 } = {}) {
  const calls = []; let active = 0;
  const stats = { maxConcurrent: 0 };
  async function run(call, produce) {
    call.index = calls.length; call.nth = calls.filter(item => item.name === call.name).length + 1;
    calls.push(call); active++; stats.maxConcurrent = Math.max(stats.maxConcurrent, active);
    const error = fail(call); const wait = latency(call);
    await (wait ? new Promise(done => setTimeout(done, wait)) : new Promise(done => setImmediate(done)));
    active--;
    const result = error ? { data: null, error } : { data: structuredClone(produce()), error: null };
    call.bytes = JSON.stringify(result.data ?? null).length;
    return result;
  }
  const supabaseServer = {
    rpc(name, args) {
      if (!(name in rpc)) throw new Error(`Unexpected rpc ${name}`);
      let pending;
      return { then: (ok, no) => (pending ??= run({ kind: 'rpc', name, args }, () => rpc[name](args))).then(ok, no) };
    },
    from(name) {
      if (!(name in tables)) throw new Error(`Unexpected table ${name}`);
      const filters = [], orders = [], described = []; let columns = '*', one = null, pending;
      const add = (op, key, value, match) => { described.push(`${key}.${op}.${value}`); filters.push(match); return query; };
      const query = {
        select(value) { columns = value; return query; },
        eq: (k, v) => add('eq', k, v, row => row[k] === v),
        lt: (k, v) => add('lt', k, v, row => row[k] < v),
        lte: (k, v) => add('lte', k, v, row => row[k] <= v),
        gt: (k, v) => add('gt', k, v, row => row[k] > v),
        gte: (k, v) => add('gte', k, v, row => row[k] >= v),
        in: (k, v) => add('in', k, v, row => v.includes(row[k])),
        is: (k, v) => add('is', k, v, row => (row[k] ?? null) === v),
        not: (k, op, v) => add(`not.${op}`, k, v, row => (row[k] ?? null) !== v),
        or(text) {
          const tests = text.split(',').map(part => { const [k, op, ...rest] = part.split('.'); const v = rest.join('.');
            return row => op === 'is' ? (row[k] ?? null) === null : row[k] != null && (op === 'gt' ? row[k] > v : op === 'gte' ? row[k] >= v : row[k] === v); });
          described.push(`or(${text})`); filters.push(row => tests.some(match => match(row))); return query;
        },
        order(k, options) { orders.push([k, options?.ascending === false ? -1 : 1]); return query; },
        limit: () => query, range: () => query,
        single() { one = 'single'; return query; },
        maybeSingle() { one = 'maybe'; return query; },
        then(ok, no) {
          pending ??= run({ kind: 'table', name, columns, filters: [...described], orders: orders.map(String) }, () => {
            const rows = tables[name].filter(row => filters.every(match => match(row)));
            rows.sort((a, b) => { for (const [k, dir] of orders) if (a[k] !== b[k]) return a[k] < b[k] ? -dir : dir; return 0; });
            const keys = columns === '*' ? null : splitTop(columns).map(part => part.split('(')[0].replace('!inner', '').trim());
            const projected = keys ? rows.map(row => Object.fromEntries(keys.map(key => [key, row[key] ?? null]))) : rows;
            return one ? projected[0] ?? null : projected;
          });
          return pending.then(ok, no);
        },
      };
      return query;
    },
  };
  return { supabaseServer, calls, stats, tables, rpc,
    count: name => calls.filter(call => call.name === name).length,
    reset() { calls.length = 0; stats.maxConcurrent = 0; } };
}

/** One module graph = one server instance. now() drives every `new Date()` in it. */
export function createApp({ db, now = () => new RealDate().toISOString(), stubs = {}, root = '.' }) {
  const cache = new Map();
  class ClockDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [now()])); }
    static now() { return new RealDate(now()).getTime(); }
  }
  const modules = { 'server-only': {}, '@/lib/supabase/server': { supabaseServer: db.supabaseServer },
    'next/server': { NextResponse: { json: (body, init) => ({ status: init?.status ?? 200, body: structuredClone(body) }) } }, ...stubs };
  return function load(file) {
    const path = resolve(root, file);
    if (cache.has(path)) return cache.get(path).exports;
    const loaded = { exports: {} }; cache.set(path, loaded);
    if (!compiled.has(path)) compiled.set(path, runInThisContext(`(function(require,module,exports,Date){${ts.transpileModule(readFileSync(path, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText}\n})`, { filename: path }));
    compiled.get(path)(name => {
      if (name in modules) return modules[name];
      if (!name.startsWith('.') && !name.startsWith('@/')) return external(name);
      let child = name.startsWith('@/') ? resolve(root, name.slice(2)) : resolve(dirname(path), name);
      if (!existsSync(child)) child += '.ts';
      return load(child);
    }, loaded, loaded.exports, ClockDate);
    return loaded.exports;
  };
}

/** Same selection as store_get_settings_overview_v1's `current`. */
export function settingsOverviewRpc(tables) {
  return ({ p_business_date: date }) => {
    const row = tables.store_setting_versions.filter(item => item.state === 'active' && item.effective_from_business_date <= date)
      .sort((a, b) => a.effective_from_business_date === b.effective_from_business_date ? b.id - a.id : a.effective_from_business_date < b.effective_from_business_date ? 1 : -1)[0];
    const policy = row?.store_attendance_policies;
    return { businessDate: date, latestRevision: 1, scheduled: null, current: row ? { id: row.id, revision: row.revision, timezone: 'Asia/Ho_Chi_Minh',
      businessDayCutoffTime: '03:00', effectiveFromBusinessDate: row.effective_from_business_date, state: 'active',
      attendancePolicy: policy ? { lateGraceMinutes: policy.late_grace_minutes, earlyLeaveGraceMinutes: policy.early_leave_grace_minutes, missingCheckoutGraceMinutes: policy.missing_checkout_grace_minutes ?? 60 } : null,
      hours: row.store_business_hours.map(hour => ({ weekday: hour.weekday, isClosed: hour.is_closed, openTime: hour.open_time, closeTime: hour.close_time })) } : null };
  };
}

export const settingVersion = (id, from, { late = 5, early = 10, missing = 60, open = '16:00', close = '01:00', closed = [], policy = true, state = 'active' } = {}) => ({
  id, revision: id, state, effective_from_business_date: from,
  store_attendance_policies: policy ? { late_grace_minutes: late, early_leave_grace_minutes: early, missing_checkout_grace_minutes: missing } : null,
  store_business_hours: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, is_closed: closed.includes(weekday), open_time: closed.includes(weekday) ? null : open, close_time: closed.includes(weekday) ? null : close })),
});
