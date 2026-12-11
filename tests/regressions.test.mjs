import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';

// Load real service modules with an isolated database; no credentials or live data required.
async function load(path, db, linkOverride) {
  const cache = new Map();
  async function module(url) {
    if (cache.has(url.href)) return cache.get(url.href);
    const m = new vm.SourceTextModule(await readFile(url, 'utf8'), { identifier: url.href });
    cache.set(url.href, m);
    await m.link(async (specifier, parent) => {
      // QA T05：可选的 linker 钩子，仅用于向 systemConfig.js 注入假 express Router；
      // 对其它 specifier 一律返回 undefined，既有 9 例的装载行为完全不变。
      if (linkOverride) { const hit = linkOverride(specifier); if (hit) return hit; }
      if (specifier === '../db.js') return new vm.SyntheticModule(['default'], function () { this.setExport('default', db); });
      if (specifier.endsWith('config.js')) return new vm.SyntheticModule(['config'], function () {
        this.setExport('config', { session: { cookieName: 'wtms_session' } });
      });
      if (specifier.startsWith('node:')) {
        const ns = await import(specifier);
        return new vm.SyntheticModule(Object.keys(ns), function () { for (const k of Object.keys(ns)) this.setExport(k, ns[k]); });
      }
      return module(new URL(specifier, parent.identifier));
    });
    return m;
  }
  const m = await module(new URL('../' + path, import.meta.url));
  await m.evaluate();
  return m.namespace;
}

function memoryDB() {
  const rows = [], idempotency = new Map(), locks = new Map(), context = new AsyncLocalStorage();
  const queryLog = [];
  // V1.2：启用字典 code -> id；delete('ops') 可模拟停用，供新增用例验证 422。
  const workTypes = new Map([['dev', 1], ['ops', 2], ['mgmt', 3]]);
  // 全局 daylock 开关在内存桩里用单个 value 模拟：'1'=ON，'0'=OFF，null=key 缺失。
  let cfgValue = '1';
  const cfgRow = () => cfgValue === null ? undefined : { value: cfgValue };
  async function lock(key) {
    const tx = context.getStore();
    assert.ok(tx, 'FOR UPDATE must run inside transaction');
    if (tx.keys.has(key)) return;
    const previous = locks.get(key) || Promise.resolve();
    let release;
    const pending = new Promise(r => { release = r; });
    locks.set(key, previous.then(() => pending));
    await previous;
    tx.keys.add(key); tx.releases.push(release);
  }
  async function query(sql, p, kind) {
    sql = sql.replace(/\s+/g, ' ').trim(); queryLog.push(sql);
    if (sql.startsWith('SELECT id FROM users') && sql.endsWith('FOR UPDATE')) { await lock('user:' + p[0]); return { id: p[0] }; }
    if (sql.startsWith('SELECT id FROM api_keys')) { await lock('key:' + p[0]); return { id: p[0] }; }
    if (sql.startsWith('SELECT id FROM work_types')) {
      const id = workTypes.get(String(p[0]));
      return id ? { id } : undefined;
    }
    if (sql.includes('FROM sync_idempotency')) return idempotency.get(p[0]);
    if (sql.startsWith('SELECT id,owner_id,name FROM projects')) return { id: 1, owner_id: 2, name: '项目' };
    if (sql.startsWith('SELECT id,name,dept_id FROM users')) return { id: 4, name: '员工', dept_id: 1 };
    if (sql.includes('SUM(hours)')) {
      const n = rows.filter(r => r.user_id === Number(p[0]) && r.date === p[1] && r.id !== p[2]).reduce((s, r) => s + r.hours, 0);
      return { n, t: n };
    }
    if (sql.startsWith('SELECT status FROM timesheets')) return rows.filter(r => r.user_id === p[0] && r.date === p[1]).map(r => ({ status: r.status }));
    if (sql.includes('FROM project_members')) return { x: 1 };
    if (sql.startsWith('SELECT dept_id')) return { dept_id: 1 };
    if (sql.startsWith('INSERT INTO timesheets')) {
      // 桩按固定下标解析参数：新增 work_type_id 列后 status 由 p[6] 顺延到 p[7]（WPS sync 的 INSERT 仍写死 'submitted'，走前一分支不受影响）。
      const r = { id: rows.length + 1, user_id: p[0], dept_id: p[1], project_id: p[2], date: p[3], hours: p[4], content: p[5], work_type_id: p[6] ?? null, status: sql.includes("'submitted'") ? 'submitted' : p[7] };
      rows.push(r); return { lastInsertRowid: r.id, changes: 1 };
    }
    if (sql.startsWith('INSERT IGNORE')) return { changes: 1 };
    if (sql.startsWith('SELECT value FROM app_meta')) return cfgRow();
    if (sql.startsWith('INSERT INTO app_meta')) { cfgValue = p[1]; return { changes: 1 }; }
    if (sql.startsWith('INSERT INTO sync_idempotency')) { idempotency.set(p[0], { body_hash: p[2], response_body: p[4] }); return { changes: 1 }; }
    if (sql.startsWith('SELECT * FROM timesheets')) return { ...rows.find(r => r.id === p[0]) };
    if (sql.startsWith('SELECT t.*')) {
      if (sql.endsWith('FOR UPDATE')) await lock('record:' + p[0]);
      const row = rows.find(r => r.id === p[0]);
      return row && { ...row, owner_id: row.project_id === 1 ? 2 : 3 };
    }
    if (sql.startsWith('UPDATE timesheets SET project_id')) {
      await lock('record:' + p[8]);
      const row = rows.find(r => r.id === p[8]);
      if (row.status === 'approved') return { changes: 0 };
      // 新增 work_type_id 列后 status 由 p[4] 顺延到 p[5]；id 仍在末位 p[8]，lock 下标不变。
      Object.assign(row, { project_id: p[0], date: p[1], hours: p[2], content: p[3], status: p[5] }); return { changes: 1 };
    }
    if (sql.startsWith("UPDATE timesheets SET status='approved'")) {
      assert.ok(context.getStore().keys.has('record:' + p[3]));
      const row = rows.find(r => r.id === p[3]);
      if (row.status !== 'submitted') return { changes: 0 };
      row.status = 'approved'; return { changes: 1 };
    }
    throw Error('Unhandled ' + kind + ': ' + sql);
  }
  return { rows, queryLog, wtCodes: workTypes, cfg: { set v(x) { cfgValue = x; }, get v() { return cfgValue; } },
    prepare: sql => Object.fromEntries(['get', 'all', 'run'].map(kind => [kind, (...p) => query(sql, p, kind)])),
    transaction: fn => (...args) => context.run({ keys: new Set(), releases: [] }, async () => {
      try { return await fn(...args); } finally { context.getStore().releases.reverse().forEach(r => r()); }
    }) };
}
const payload = { projectId: 1, date: '2026-01-12', hours: 13, content: '任务', submit: true };
const batch = { project: { projectId: 1 }, records: [{ username: 'dev1', date: payload.date, hours: 13 }] };

test('role endpoints enforce first-password gate and retain normal authorization', async () => {
  const { requireRole } = await load('src/middleware/auth.js', {});
  for (const [user, code] of [[null, 'UNAUTHORIZED'], [{ role: 'admin', mustChangePassword: true }, 'FORBIDDEN'], [{ role: 'dev' }, 'FORBIDDEN'], [{ role: 'admin' }, undefined]]) {
    let result; requireRole('admin')({ user }, {}, e => { result = e?.code; }); assert.equal(result, code);
  }
});

test('concurrent web creates cannot exceed 24h', async () => {
  const db = memoryDB(), svc = await load('src/services/timesheetService.js', db);
  const results = await Promise.allSettled([svc.create({ id: 4 }, payload), svc.create({ id: 4 }, payload)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'HOURS_EXCEEDED'); assert.equal(db.rows.length, 1);
});

test('web and WPS writes share the same daily limit lock', async () => {
  const db = memoryDB(), web = await load('src/services/timesheetService.js', db), wps = await load('src/services/integrationService.js', db);
  const results = await Promise.allSettled([web.create({ id: 4 }, payload), wps.syncWorkHours({ id: 1 }, batch, 'batch')]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1); assert.equal(db.rows.length, 1);
});

test('identical WPS retries replay success before checking accumulated hours', async () => {
  const db = memoryDB(), svc = await load('src/services/integrationService.js', db);
  await svc.syncWorkHours({ id: 1 }, batch, 'batch');
  const replay = await svc.syncWorkHours({ id: 1 }, batch, 'batch');
  assert.equal(replay.duplicate, true); assert.equal(replay.accepted, 1); assert.equal(db.rows.length, 1);
  await assert.rejects(svc.syncWorkHours({ id: 1 }, { ...batch, records: [{ ...batch.records[0], hours: 14 }] }, 'batch'), { code: 'IDEMPOTENCY_CONFLICT' });
});

test('simultaneous retries insert only once', async () => {
  const db = memoryDB(), svc = await load('src/services/integrationService.js', db);
  const results = await Promise.all([svc.syncWorkHours({ id: 1 }, batch, 'batch'), svc.syncWorkHours({ id: 1 }, batch, 'batch')]);
  assert.equal(results.filter(r => r.duplicate).length, 1); assert.equal(db.rows.length, 1);
});

test('moving to another project and auditing cannot approve with stale project permission', async () => {
  const db = memoryDB(), svc = await load('src/services/timesheetService.js', db);
  await svc.create({ id: 4 }, payload);
  const results = await Promise.allSettled([
    svc.update({ id: 4 }, 1, { ...payload, projectId: 2 }),
    svc.audit({ id: 2, role: 'pm' }, 1, 'approve'),
  ]);
  assert.ok(results.some(r => r.status === 'fulfilled'));
  assert.ok(!(db.rows[0].project_id === 2 && db.rows[0].status === 'approved'));
});

test('statistics retain former members, sort by maintained order and reconcile totals', async () => {
  const db = { prepare: sql => ({ get: async () => ({ name: '项目', owner_id: 2 }), all: async () => {
    if (sql.includes('date >')) return [];
    if (sql.includes('DISTINCT owner_id')) return [{ owner_id: 2 }]; // 负责人并集（全路径口径，见 statsService）
    if (sql.includes('SELECT t.user_id')) return [{ user_id: 4, date: payload.date, hours: 7 }];
    if (sql.includes('DISTINCT user_id')) return [{ user_id: 2 }, { user_id: 5 }];
    if (sql.includes('SELECT u.id')) return [{ id: 2, name: '负责人', sort_order: 20 }, { id: 4, name: '历史成员', sort_order: 10 }, { id: 5, name: '成员', sort_order: 10 }];
    throw Error(sql);
  } }) };
  const svc = await load('src/services/statsService.js', db), stats = await svc.projectStats(1, '2026-01', 'approved', [1]);
  assert.deepEqual(Array.from(stats.memberRows, r => r.userId), [4, 5, 2]);
  assert.equal(stats.memberRows.reduce((s, r) => s + r.sum, 0), stats.grand); assert.equal(stats.grand, 7);
});

for (const [action, submitted] of [['add-submit', true], ['add-save', false]]) {
  test('monthly day editor handles ' + action, async () => {
    let handler; const writes = [], messages = [];
    const body = { innerHTML: '', addEventListener: (_, fn) => { handler = fn; } };
    const context = vm.createContext({ state: { user: { id: 4 } }, weekdayOf: () => '一', esc: String, opt: () => '', fmtH: String,
      openModal: () => ({ querySelector: () => body }), toast: (...args) => messages.push(args), checkHoursRule: async () => true,
      api: { get: async path => path.startsWith('/api/projects') ? [{ id: 1, name: '项目' }] : [], post: async (...args) => writes.push(args) } });
    vm.runInContext(await readFile(new URL('../public/js/views-monthly.js', import.meta.url), 'utf8'), context);
    await context.openDayEditor(payload.date);
    const card = { classList: { contains: name => name === 'add-card' }, querySelector: selector => ({ value: selector.includes('project') ? '1' : selector.includes('hours') ? '7' : '任务' }) };
    const button = { dataset: { act: action }, closest: () => card };
    await handler({ target: { closest: () => button } });
    assert.equal(writes.length, 1); assert.equal(writes[0][0], '/api/timesheets'); assert.equal(writes[0][1].submit, submitted);
    assert.equal(messages[0][1], undefined);
  });
}

/* ===================== T05 · daylock 全局开关独立验证（QA 追加；既有 9 例断言与语义未改） ===================== */
const DAY = '2026-01-12';
const FUTURE = '2099-12-31';
const U = { id: 4 };
const mkPayload = (o = {}) => ({ projectId: 1, date: DAY, hours: 7, content: '任务', submit: true, ...o });

/** 真实路径构造「该日全部 approved」：create(submitted) → audit(approve)；补齐审核列后取 S0 全字段快照。 */
async function approvedDay(svc, db, { hours = 7, projectId = 1 } = {}) {
  const r = await svc.create(U, mkPayload({ hours, projectId }));
  const id = r.record.id;
  await svc.audit({ id: 2, role: 'pm' }, id, 'approve');
  const row = db.rows.find(x => x.id === id);
  // 内存桩只映射业务列，补上真实表的审核/时间列，用于「S0 全字段逐字段零变更」比对。
  Object.assign(row, {
    work_type_id: null, submit_time: '2026-01-12 09:00', audit_time: '2026-01-12 10:00',
    auditor_id: 2, audit_comment: '', created_at: '2026-01-12 09:00', updated_at: '2026-01-12 10:00',
  });
  assert.equal(row.status, 'approved');
  return { id, snapshot: { ...row } };
}
const dayEditableQuery = db => db.queryLog.some(s => s.startsWith('SELECT status FROM timesheets'));
const cfgReadCount = db => db.queryLog.filter(s => s.startsWith('SELECT value FROM app_meta')).length;

/** 假 express Router：捕获 systemConfig.js 注册的真实 handler 链。 */
function fakeExpress(routes) {
  const Router = () => ({
    get: (path, ...handlers) => routes.get.push({ path, handlers }),
    put: (path, ...handlers) => routes.put.push({ path, handlers }),
    post: () => {}, delete: () => {},
  });
  return new vm.SyntheticModule(['Router'], function () { this.setExport('Router', Router); });
}

/** 顺序执行 Express handler 链，返回首个 res.json 或 next(err)。 */
function runChain(handlers, req) {
  return new Promise(resolve => {
    const res = { json: body => resolve({ body }) };
    let i = 0, settled = false;
    const done = v => { if (!settled) { settled = true; resolve(v); } };
    const next = e => {
      if (e) return done({ error: e });
      const h = handlers[i++];
      if (!h) return done({ end: true });
      try { Promise.resolve(h(req, res, next)).catch(next); } catch (err) { next(err); }
    };
    next();
  });
}
const reqOf = (user, body) => ({ user, body: body || {}, path: '/daylock', baseUrl: '/api/system-config', headers: {} });

test('T05-1 isDayLockEnabled 解析矩阵：仅 \'0\' 为 false；查询异常 fail-safe 回退 ON；写入路径', async () => {
  const db = memoryDB();
  const cfg = await load('src/services/systemConfigService.js', db);
  for (const [v, expected] of [['1', true], ['0', false], [null, true], ['', true],
    ['false', true], [0, true], ['abc', true], [' 0 ', true], [false, true], [1, true]]) {
    db.cfg.v = v;
    assert.equal(await cfg.isDayLockEnabled(), expected, `cfg=${JSON.stringify(v)}`);
  }
  // 查询抛异常：整条查询 try/catch → true（不把可成功的写入变成 500）
  const db2 = memoryDB();
  const orig2 = db2.prepare;
  db2.prepare = sql => sql.includes('app_meta')
    ? { get: async () => { throw new Error('db down'); }, all: async () => [], run: async () => ({ changes: 1 }) }
    : orig2(sql);
  const cfg2 = await load('src/services/systemConfigService.js', db2);
  assert.equal(await cfg2.isDayLockEnabled(), true, '查询异常必须 fail-safe 回退 ON');
  // 写入：合法布尔 upsert + 非布尔拒绝 + 写入异常不吞
  db.cfg.v = '1';
  assert.equal(await cfg.setDayLockEnabled(false), false);
  assert.equal(db.cfg.v, '0');
  assert.equal(await cfg.isDayLockEnabled(), false);
  assert.equal(await cfg.setDayLockEnabled(true), true);
  assert.equal(db.cfg.v, '1');
  assert.equal(await cfg.isDayLockEnabled(), true);
  await assert.rejects(cfg.setDayLockEnabled('0'), { name: 'TypeError' });
  const db3 = memoryDB();
  const orig3 = db3.prepare;
  db3.prepare = sql => sql.startsWith('INSERT INTO app_meta')
    ? { get: async () => undefined, all: async () => [], run: async () => { throw new Error('write fail'); } }
    : orig3(sql);
  const cfg3 = await load('src/services/systemConfigService.js', db3);
  await assert.rejects(cfg3.setDayLockEnabled(false), /write fail/);
});

test('T05-2 默认 ON（含 key 缺失 / 异常值）→ DAY_NOT_EDITABLE、editable:false、数据与 S0 一致', async () => {
  for (const v of ['1', null, '', 'false', 0, 'abc']) {
    const db = memoryDB();
    const svc = await load('src/services/timesheetService.js', db);
    const cfg = await load('src/services/systemConfigService.js', db);
    const { id, snapshot } = await approvedDay(svc, db);
    db.queryLog.length = 0;
    db.cfg.v = v;
    assert.equal(await cfg.isDayLockEnabled(), true, `cfg=${JSON.stringify(v)}`);
    for (const projectId of [1, 2]) {   // P1 当前项目 + P2 空白项目（跨项目残留锁）
      await assert.rejects(
        svc.create(U, mkPayload({ hours: 7, projectId, content: 'ON 场景' })),
        { code: 'DAY_NOT_EDITABLE', message: '该日工时已全部通过审核，不可再填报' });
      const sum = await svc.daySummary(U, DAY);
      assert.equal(sum.editable, false);
      assert.equal(sum.total, 7);
      assert.ok(dayEditableQuery(db), 'ON 必须执行 dayEditable 的 SELECT status FROM timesheets');
      assert.equal(db.rows.length, 1, '被拦截时不得落库');
      assert.deepEqual(db.rows.find(x => x.id === id), snapshot, 'S0 全字段逐字段零变更');
    }
  }
});

test('T05-3 OFF 场景 2/3：P1 与空白 P2 均可新增（draft/submitted 两态），approved 旧行不变，OFF 短路', async () => {
  for (const projectId of [1, 2]) {
    for (const submit of [true, false]) {
      const db = memoryDB();
      const svc = await load('src/services/timesheetService.js', db);
      const { id, snapshot } = await approvedDay(svc, db);
      db.cfg.v = '0';
      db.queryLog.length = 0;
      const r = await svc.create(U, mkPayload({ hours: 7, projectId, submit, content: 'OFF 新增' }));
      assert.equal(r.record.project_id, projectId);
      assert.equal(r.record.date, DAY);
      assert.equal(r.record.status, submit ? 'submitted' : 'draft');
      assert.equal(db.rows.length, 2);
      assert.equal(dayEditableQuery(db), false, 'OFF 必须短路，不查 dayEditable');
      assert.equal(cfgReadCount(db), 1, 'OFF 仍实时读一次配置');
      assert.equal((await svc.daySummary(U, DAY)).editable, true);
      assert.deepEqual(db.rows.find(x => x.id === id), snapshot, 'approved 旧行（含审核列）零变更');
    }
  }
});

test('T05-4 OFF 场景 4 反向护栏 + 4 入口：approved 只读、24h/未来日期/非成员仍拦截、改日期 PUT 成功', async () => {
  const db = memoryDB();
  const svc = await load('src/services/timesheetService.js', db);
  const { id, snapshot } = await approvedDay(svc, db);
  // 另建一条非 approved 行（D-1 日），用于「④ 编辑器改日期 PUT」入口
  const moved = await svc.create(U, mkPayload({ date: '2026-01-11', hours: 3, content: '待移入', submit: false }));
  const movedId = moved.record.id;
  db.cfg.v = '0';
  db.queryLog.length = 0;

  // 对 S0 任一 approved 行 PUT / DELETE 仍 409 STATE_CONFLICT
  await assert.rejects(svc.update(U, id, mkPayload({ hours: 8 })), { code: 'STATE_CONFLICT' });
  await assert.rejects(svc.remove(U, id), { code: 'STATE_CONFLICT' });
  assert.deepEqual(db.rows.find(x => x.id === id), snapshot, '审核数据零变更');

  // 其余校验顺序不变：24h / 未来日期均在配置读取之前抛出 → 开关只跳过一条分支
  await assert.rejects(svc.create(U, mkPayload({ hours: 18 })), { code: 'HOURS_EXCEEDED' });  // 7+18=25
  await assert.rejects(svc.create(U, mkPayload({ date: FUTURE, hours: 1 })), { code: 'FUTURE_DATE' });
  assert.equal(cfgReadCount(db), 0, '这两项在配置读取前即被拦截');
  const origPrepare = db.prepare;
  db.prepare = sql => {
    const stmt = origPrepare(sql);
    return sql.includes('FROM project_members') ? { ...stmt, get: async () => undefined } : stmt;
  };
  await assert.rejects(svc.create(U, mkPayload({ projectId: 2, hours: 1 })), { code: 'NOT_MEMBER' });
  db.prepare = origPrepare;

  // ① 填报页 POST / ③ 日编辑弹窗 POST 由 T05-3 的 create 两态覆盖；此处补 ④ 改日期 PUT
  const put = await svc.update(U, movedId, mkPayload({ date: DAY, hours: 3, projectId: 1, content: '移入 D 日' }));
  assert.equal(put.record.date, DAY);
  assert.equal(dayEditableQuery(db), false, 'OFF 下 update 改日期同样短路');
  assert.equal((await svc.daySummary(U, DAY)).editable, true);
  assert.deepEqual(db.rows.find(x => x.id === id), snapshot, '审核数据零变更');
});

test('T05-5 零缓存切换即时生效；validatePayload 与 daySummary 同源同函数口径一致', async () => {
  const db = memoryDB();
  const svc = await load('src/services/timesheetService.js', db);
  await approvedDay(svc, db);
  db.queryLog.length = 0;
  db.cfg.v = '1';
  await assert.rejects(svc.create(U, mkPayload({ hours: 1 })), { code: 'DAY_NOT_EDITABLE' });
  assert.equal(cfgReadCount(db), 1);
  db.queryLog.length = 0;
  db.cfg.v = '0';
  await svc.create(U, mkPayload({ hours: 1, projectId: 2 }));
  assert.equal(cfgReadCount(db), 1, '同一 db 切换后立即按新值裁决（无缓存）');
  assert.equal(db.rows.length, 2);
  db.rows.length = 1;   // 撤销 OFF 期间新增的 submitted 行，恢复「该日全 approved」前提
  db.cfg.v = '1';       // 再切回 ON：立即恢复拦截
  await assert.rejects(svc.create(U, mkPayload({ hours: 1 })), { code: 'DAY_NOT_EDITABLE' });

  for (const v of ['1', '0', null, 'abc']) {
    db.cfg.v = v;
    const sum = await svc.daySummary(U, DAY);
    const outcome = await svc.create(U, mkPayload({ hours: 1, content: '口径' })).then(() => 'ok', e => e.code);
    assert.equal(sum.editable, outcome === 'ok', `cfg=${JSON.stringify(v)} 两处口径须一致`);
    assert.equal(outcome, v === '0' ? 'ok' : 'DAY_NOT_EDITABLE');
    db.rows.length = 1;   // 每轮恢复 S0，保证 dayEditable 前提不变
    db.queryLog.length = 0;
  }
});

test('T05-6 服务端忽略客户端声明：body 夹带 dayLockEnabled/dayLockDisabled/force 仍按 DB 值裁决', async () => {
  for (const [v, extras, expect] of [
    ['1', { dayLockEnabled: false, dayLockDisabled: true, force: true, skipDayLock: true }, 'DAY_NOT_EDITABLE'],
    ['0', { dayLockEnabled: true, dayLockDisabled: false }, 'ok'],
  ]) {
    const db = memoryDB();
    const svc = await load('src/services/timesheetService.js', db);
    const { snapshot } = await approvedDay(svc, db);
    db.cfg.v = v;
    const outcome = await svc.create(U, { ...mkPayload({ hours: 7, projectId: 2 }), ...extras }).then(() => 'ok', e => e.code);
    assert.equal(outcome, expect);
    assert.deepEqual(db.rows[0], snapshot);
    const src = await readFile(new URL('../src/services/systemConfigService.js', import.meta.url), 'utf8');
    assert.match(src, /export async function isDayLockEnabled\(\)/, '读取函数不接受任何客户端入参');
  }
});

test('T05-7 路由权限与入参：vm linker 注入假 express Router，直接调用真实 handler 验证 400/403/200', async () => {
  const db = memoryDB();
  const routes = { get: [], put: [] };
  const expressStub = fakeExpress(routes);
  await load('src/routes/systemConfig.js', db, s => s === 'express' ? expressStub : undefined);

  const get = routes.get.find(r => r.path === '/daylock');
  const put = routes.put.find(r => r.path === '/daylock');
  assert.ok(get && put, 'GET/PUT /daylock 均已注册');
  assert.equal(get.handlers.length, 2, 'GET 只有 requireAuth + wrap');
  assert.equal(put.handlers.length, 3, 'PUT 为 requireAuth + requireRole(admin) + wrap');

  // GET：未登录 401；dev/pm 可读，返回 DB 实时值
  assert.equal((await runChain(get.handlers, reqOf(null))).error.code, 'UNAUTHORIZED');
  for (const role of ['dev', 'pm', 'admin']) {
    db.cfg.v = '0';
    const g = await runChain(get.handlers, reqOf({ id: 4, role }));
    assert.equal(g.body.dayLockEnabled, false, `${role} 可读到 OFF`);
    db.cfg.v = '1';
    assert.equal((await runChain(get.handlers, reqOf({ id: 4, role }))).body.dayLockEnabled, true);
  }
  // PUT：dev/pm 403；未登录 401；首次改密 403
  for (const role of ['dev', 'pm']) {
    assert.equal((await runChain(put.handlers, reqOf({ id: 4, role }, { dayLockEnabled: false }))).error.code, 'FORBIDDEN');
  }
  assert.equal((await runChain(put.handlers, reqOf(null, { dayLockEnabled: false }))).error.code, 'UNAUTHORIZED');
  assert.equal((await runChain(put.handlers, reqOf({ id: 1, role: 'admin', mustChangePassword: true }, { dayLockEnabled: false }))).error.code, 'FORBIDDEN');
  // PUT：admin 非布尔 → 400 VALIDATION_ERROR 原文案
  for (const value of [undefined, null, 0, 1, 'false', '1', {}, []]) {
    const r = await runChain(put.handlers, reqOf({ id: 1, role: 'admin' }, { dayLockEnabled: value }));
    assert.equal(r.error.code, 'VALIDATION_ERROR');
    assert.equal(r.error.message, '开关取值必须为布尔值');
    assert.equal(r.error.status, 400);
  }
  // PUT：admin 合法布尔 → 写库且回读一致
  const ok = await runChain(put.handlers, reqOf({ id: 1, role: 'admin' }, { dayLockEnabled: false }));
  assert.equal(ok.body.dayLockEnabled, false);
  assert.equal(db.cfg.v, '0', '真实 handler 写入落到 app_meta');
  assert.equal((await runChain(get.handlers, reqOf({ id: 1, role: 'admin' }))).body.dayLockEnabled, false);
  const ok2 = await runChain(put.handlers, reqOf({ id: 1, role: 'admin' }, { dayLockEnabled: true }));
  assert.equal(ok2.body.dayLockEnabled, true);
  assert.equal(db.cfg.v, '1');
});

test('T05-8 源码静态一致性：dayEditable/create/update 未改、护栏未改、配置读取唯一、迁移与初始化', async () => {
  const read = async p => readFile(new URL('../' + p, import.meta.url), 'utf8');
  const ts = await read('src/services/timesheetService.js');
  // dayEditable 原名 / 签名 / SQL / 导出未改
  assert.match(ts, /export async function dayEditable\(userId, date\) \{/);
  assert.match(ts, /const rows = await db\.prepare\('SELECT status FROM timesheets WHERE user_id = \? AND date = \?'\)\.all\(userId, date\);/);
  assert.match(ts, /return rows\.length === 0 \|\| rows\.some\(r => r\.status !== 'approved'\);/);
  // canAddOrMoveOnDay 非导出；只被 validatePayload / daySummary 复用；配置读取仅一处
  assert.match(ts, /async function canAddOrMoveOnDay\(userId, date\)/);
  assert.doesNotMatch(ts, /export\s+(async\s+)?function canAddOrMoveOnDay/);
  assert.equal((ts.match(/canAddOrMoveOnDay\(/g) || []).length, 3);
  assert.equal((ts.match(/await isDayLockEnabled\(\)/g) || []).length, 1);
  // validatePayload 其余 7 项校验顺序 / 错误码 / 文案未改
  for (const token of ["'VALIDATION_ERROR', '请选择项目'", "'VALIDATION_ERROR', '日期格式非法，应为 YYYY-MM-DD'",
    "'FUTURE_DATE'", "'VALIDATION_ERROR', '工时必须大于 0 且不超过 24 小时'", "'VALIDATION_ERROR', '工作内容不能为空'",
    "'NOT_MEMBER'", "'HOURS_EXCEEDED'", "'DAY_NOT_EDITABLE', '该日工时已全部通过审核，不可再填报'"]) {
    assert.ok(ts.includes(token), '缺失校验: ' + token);
  }
  // approved 只读护栏（update :120 / remove :163）未改
  assert.match(ts, /throw err\('STATE_CONFLICT', '该记录已通过审核并生效，不可修改'/);
  assert.match(ts, /throw err\('STATE_CONFLICT', '该记录已通过审核并生效，不可删除'/);
  assert.match(ts, /DELETE FROM timesheets WHERE id = \? AND status != 'approved'/);
  assert.match(await read('src/utils/http.js'), /DAY_NOT_EDITABLE: \{ status: 409, code: 'DAY_NOT_EDITABLE' \}/);

  // 配置读取实现唯一：遍历 src/ 全部 .js，仅 systemConfigService.js 触及 app_meta 读 / 键名
  const { readdir } = await import('node:fs/promises');
  const collect = async (dirURL, out = []) => {
    for (const e of await readdir(dirURL, { withFileTypes: true })) {
      const u = new URL(e.name + (e.isDirectory() ? '/' : ''), dirURL);
      if (e.isDirectory()) await collect(u, out);
      else if (e.name.endsWith('.js')) out.push(u);
    }
    return out;
  };
  const readers = [];
  for (const u of await collect(new URL('../src/', import.meta.url))) {
    if (/SELECT value FROM app_meta|day_lock_after_approved/.test(await readFile(u, 'utf8'))) readers.push(u.pathname);
  }
  assert.equal(readers.length, 1, '配置读取只有 isDayLockEnabled() 一处');
  assert.ok(readers[0].endsWith('/services/systemConfigService.js'));

  // 路由 / server.js 挂载顺序
  const route = await read('src/routes/systemConfig.js');
  const getLine = route.split('\n').find(l => l.includes("router.get('/daylock'"));
  const putLine = route.split('\n').find(l => l.includes("router.put('/daylock'"));
  assert.match(getLine, /requireAuth/);
  assert.doesNotMatch(getLine, /requireRole/);
  assert.match(putLine, /requireAuth, requireRole\('admin'\)/);
  assert.match(route, /typeof value !== 'boolean'/);
  assert.match(route, /开关取值必须为布尔值/);
  const server = await read('server.js');
  assert.ok(server.indexOf("app.use('/api/system-config', systemConfigRoutes)") < server.indexOf("app.use('/api', notFoundHandler)"));
  const tsRoutes = await read('src/routes/timesheets.js');
  assert.ok(!/dayLockEnabled|setDayLockEnabled|isDayLockEnabled/.test(tsRoutes), 'timesheets 路由仅注释、无逻辑改动');

  // 迁移幂等且不触碰 timesheets；两份 init SQL 同步；CSS 括号配平
  const mig = await read('scripts/migrate-daylock.sql');
  assert.match(mig, /INSERT IGNORE INTO app_meta/);
  assert.doesNotMatch(mig, /^\s*(UPDATE|DELETE|ALTER|CREATE TABLE|DROP|TRUNCATE)\b/im);
  assert.ok(!/timesheets/i.test(mig.replace(/--[^\n]*/g, '')), '迁移脚本不引用 timesheets 表');
  for (const f of ['scripts/init.sql', 'scripts/init-workhour.sql']) {
    assert.match(await read(f), /INSERT INTO app_meta \(`key`, value\) VALUES \('day_lock_after_approved', '1'\)/);
  }
  const css = await read('public/css/style.css');
  assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length);
  assert.match(css, /\.dl-switch/);

  // 未改清单：index.html 加载顺序、前端全局依赖、WPS 与填报页零改动
  const idx = await read('public/index.html');
  assert.ok(idx.indexOf('/js/util.js') < idx.indexOf('/js/views-monthly.js'));
  assert.ok(idx.indexOf('/js/util.js') < idx.indexOf('/js/views-admin.js'));
  const util = await read('public/js/util.js');
  assert.match(util, /async function fetchDayLockEnabled\(\)/);
  assert.match(util, /const \$ /);
  assert.match(util, /const esc = /);
  assert.match(await read('public/js/ui.js'), /function toast\(/);
  assert.match(await read('public/js/api.js'), /put: /);
  const admin = await read('public/js/views-admin.js');
  assert.match(admin, /await fetchDayLockEnabled\(\)/);
  assert.match(admin, /api\.put\('\/api\/system-config\/daylock'/);
  for (const f of ['public/js/views-fill.js', 'public/js/app.js', 'public/js/api.js', 'public/js/ui.js', 'src/services/integrationService.js']) {
    assert.ok(!/daylock|day_lock|dayLockEnabled|fetchDayLockEnabled|isDayLockEnabled/i.test(await read(f)), f + ' 应零改动');
  }
});

test('T05-9 前端运行时：月度视图 ON/OFF 的 locked 与点击守卫、approved 只读卡片', async () => {
  const monthlySrc = await readFile(new URL('../public/js/views-monthly.js', import.meta.url), 'utf8');
  const approvedRec = { id: 1, projectId: 1, date: DAY, hours: 7, content: '已审内容', status: 'approved', projectName: 'P1' };

  async function render(dayLockOn, cfgThrows) {
    let clickHandler, cfgCalls = 0;
    // 注意：views-monthly.js 内的 openDayEditor 函数声明会覆盖 context 同名属性，
    // 因此用 openModal / api.get 的调用记录来观测「弹窗是否被打开」，而非注入同名 stub。
    const calls = { toasts: [], modals: [], gets: [] };
    const main = {
      _html: '', set innerHTML(v) { this._html = v; }, get innerHTML() { return this._html; },
      querySelector: () => ({ addEventListener: (_, fn) => { clickHandler = fn; } }),
    };
    const ctx = vm.createContext({
      state: { user: { id: 4 }, month: '2026-01', today: '2026-01-30' },
      curYM: () => '2026-01', daysInMonth: () => 31, pad: n => String(n).padStart(2, '0'),
      weekdayOf: () => '一', isWeekend: () => false, fmtH: h => String(h), esc: String, opt: () => '',
      badge: st => `<span>${st}</span>`, STATUS: { approved: { label: '已通过', cls: 'b-ok' } },
      $: () => ({ addEventListener: () => {} }),
      openModal: title => { calls.modals.push(title); return { querySelector: () => ({ innerHTML: '', addEventListener: () => {} }) }; },
      api: { get: async p => {
          calls.gets.push(p);
          if (p.startsWith('/api/timesheets/monthly')) {
            return { today: '2026-01-30', records: [approvedRec], projects: [{ id: 1, name: 'P1' }, { id: 2, name: 'P2' }] };
          }
          if (p.startsWith('/api/projects')) return [{ id: 1, name: 'P1' }];
          return [approvedRec];   // /api/timesheets?from=...&to=...（日编辑弹窗）
        }, post: async () => ({}), put: async () => ({}), del: async () => ({}) },
      fetchDayLockEnabled: async () => { cfgCalls++; if (cfgThrows) throw new Error('net down'); return dayLockOn; },
      toast: (...a) => calls.toasts.push(a),
      checkHoursRule: async () => true, uiConfirm: async () => true, handleConflict: () => {},
    });
    vm.runInContext(monthlySrc, ctx);
    await ctx.renderMonthly(main);
    return { main, calls, cfgCalls,
      click: async td => { clickHandler({ target: { closest: () => td } }); await new Promise(r => setImmediate(r)); } };
  }

  // ON：P2 空单元格 locked、legend 提示、点击弹出「已全部通过」toast 且不打开弹窗
  {
    const r = await render(true, false);
    assert.equal(r.cfgCalls, 1);
    assert.match(r.main.innerHTML, /class="c-empty locked"/);
    assert.match(r.main.innerHTML, /已全部通过的日期为只读/);
    await r.click({ dataset: { date: DAY }, classList: { contains: c => c === 'locked' } });
    assert.equal(r.calls.modals.length, 0, '锁定日不得打开日编辑弹窗');
    assert.equal(r.calls.toasts[0][0], '该日记录已全部通过，不可修改');
  }
  // OFF：空单元格 unlocked、legend 切换、点击直接打开弹窗且无「已全部通过」toast
  {
    const r = await render(false, false);
    assert.match(r.main.innerHTML, /class="c-empty editable"/);
    assert.doesNotMatch(r.main.innerHTML, /class="c-empty locked"/);
    assert.match(r.main.innerHTML, /已关闭审核后填报限制/);
    await r.click({ dataset: { date: DAY }, classList: { contains: () => false } });
    assert.equal(r.calls.modals.length, 1, '空单元格应打开日编辑弹窗');
    assert.match(r.calls.modals[0], /编辑 2026-01-12/);
    assert.equal(r.calls.toasts.length, 0, '不得出现「已全部通过」toast');
  }
  // 配置读取失败：.catch(() => true) fail-safe 回退 ON
  {
    const r = await render(false, true);
    assert.match(r.main.innerHTML, /class="c-empty locked"/);
    assert.match(r.main.innerHTML, /已全部通过的日期为只读/);
  }
  // 日编辑弹窗：approved 仍渲染只读卡片（无编辑/删除入口）
  {
    let handler;
    const body = { innerHTML: '', addEventListener: (_, fn) => { handler = fn; } };
    const ctx = vm.createContext({
      state: { user: { id: 4 } }, weekdayOf: () => '一', esc: String, opt: () => '', fmtH: String,
      badge: st => `<span>${st}</span>`, STATUS: { approved: { label: '已通过', cls: 'b-ok' } },
      openModal: () => ({ querySelector: () => body }), toast: () => {}, checkHoursRule: async () => true,
      api: { get: async p => p.startsWith('/api/projects') ? [{ id: 1, name: 'P1' }] : [approvedRec] },
    });
    vm.runInContext(monthlySrc, ctx);
    await ctx.openDayEditor(DAY);
    assert.match(body.innerHTML, /rec-card ro/);
    assert.match(body.innerHTML, /已生效，不可修改/);
    assert.ok(!body.innerHTML.includes('data-act="del"'), 'approved 卡片不得有删除按钮');
    assert.ok(!body.innerHTML.includes('data-act="save"'), 'approved 卡片不得有保存按钮');
  }
});

test('T05-10 系统设置面板 renderSystemTab：读失败禁用 toggle、即点即存 + 回读、PUT 失败回滚', async () => {
  const adminSrc = await readFile(new URL('../public/js/views-admin.js', import.meta.url), 'utf8');
  async function panel({ readValue, readThrows, putThrows }) {
    const els = {};
    const el = id => els[id] || (els[id] = {
      id, disabled: true, checked: false, textContent: '', _html: '',
      set innerHTML(v) { this._html = v; }, get innerHTML() { return this._html; },
      addEventListener: (ev, fn) => { els[id].onChange = fn; },
    });
    const body = el('#base-body');
    const calls = { puts: [], toasts: [] };
    const ctx = vm.createContext({
      state: { user: { id: 1, role: 'admin' } },
      $: sel => el(sel), $$: () => [], esc: String, opt: () => '', badge: () => '', STATUS: {}, fmtH: String,
      empty: () => '', ROLE_LABEL: {}, unitText: () => 'h', workTypeDictReady: () => false,
      api: { get: async () => [], put: async (...a) => { calls.puts.push(a); if (putThrows) throw new Error('put fail'); return { dayLockEnabled: true }; },
        post: async () => ({}), del: async () => ({}) },
      fetchDayLockEnabled: async () => { if (readThrows) throw new Error('read fail'); return readValue; },
      toast: (...a) => calls.toasts.push(a), renderView: () => {}, uiConfirm: async () => true,
      uiPrompt: async () => '', openModal: () => ({}), closeModal: () => {},
    });
    vm.runInContext(adminSrc, ctx);
    await ctx.renderSystemTab(body);
    return { els, calls, toggle: el('#dl-toggle') };
  }
  {
    const p = await panel({ readThrows: true });
    assert.equal(p.toggle.disabled, true, '读失败 toggle 保持 disabled');
    assert.equal(p.els['#dl-state'].textContent, '读取失败');
    assert.match(p.els['#dl-msg'].textContent, /无法读取当前设置/);
    assert.equal(p.toggle.onChange, undefined, '读失败不绑定 change');
  }
  {
    const p = await panel({ readValue: true });
    assert.equal(p.toggle.disabled, false);
    assert.equal(p.els['#dl-state'].textContent, '已开启');
    assert.ok(p.toggle.onChange);
    p.toggle.checked = false;
    await p.toggle.onChange();
    assert.equal(p.calls.puts.length, 1);
    assert.equal(p.calls.puts[0][0], '/api/system-config/daylock');
    assert.equal(p.calls.puts[0][1].dayLockEnabled, false, '即点即存传布尔值');
    assert.equal(p.toggle.disabled, false, 'finally 恢复可操作');
  }
  {
    const p = await panel({ readValue: true, putThrows: true });
    p.toggle.checked = false;
    await p.toggle.onChange();
    assert.equal(p.toggle.checked, true, 'PUT 失败回滚到服务端已确认值');
    assert.match(p.els['#dl-msg'].textContent, /设置未保存/);
  }
});

/* ===================== V1.2 · WPS 同步可选工时类型（批次 A 新增；既有 19 例零改动） ===================== */
/** 复用文件顶部的 batch / payload 常量，日期口径与现网用例保持一致。 */
const wpsBody = (o = {}) => ({ ...batch, ...o });

test('V1.2-1 不传任何类型字段：落 NULL 未分类，accepted 与响应结构不变', async () => {
  const db = memoryDB(), svc = await load('src/services/integrationService.js', db);
  const res = await svc.syncWorkHours({ id: 1 }, batch, 'v12-none');
  assert.equal(res.code, 'OK');
  assert.equal(res.accepted, 1);
  assert.equal(res.duplicate, false);
  assert.equal(db.rows.length, 1);
  assert.equal(db.rows[0].work_type_id, null);
  assert.equal(db.rows[0].status, 'submitted');
});

test('V1.2-2 批次级 workTypeCode 作为整批默认类型', async () => {
  const db = memoryDB(), svc = await load('src/services/integrationService.js', db);
  const body = wpsBody({ workTypeCode: 'dev', records: [
    { username: 'dev1', date: payload.date, hours: 3 },
    { username: 'dev1', date: payload.date, hours: 4 },
  ] });
  const res = await svc.syncWorkHours({ id: 1 }, body, 'v12-batch');
  assert.equal(res.accepted, 2);
  assert.equal(db.rows.length, 2);
  assert.ok(db.rows.every(r => r.work_type_id === 1), '所有行继承批次默认 dev=1');
});

test('V1.2-3 记录级覆盖批次默认：ops / 显式 null / 空串', async () => {
  const db = memoryDB(), svc = await load('src/services/integrationService.js', db);
  const body = wpsBody({ workTypeCode: 'dev', records: [
    { username: 'dev1', date: payload.date, hours: 1 },
    { username: 'dev1', date: payload.date, hours: 1, workTypeCode: 'ops' },
    { username: 'dev1', date: payload.date, hours: 1, workTypeCode: null },
    { username: 'dev1', date: payload.date, hours: 1, workTypeCode: '' },
  ] });
  const res = await svc.syncWorkHours({ id: 1 }, body, 'v12-record');
  assert.equal(res.accepted, 4);
  assert.deepEqual(db.rows.map(r => r.work_type_id), [1, 2, null, null]);
});

test('V1.2-4 非法 / 停用编码：整批 422 INVALID_RECORD，errors 指向 workTypeCode，不落库', async () => {
  for (const [label, setup, code] of [
    ['非法 code', () => {}, 'nope'],
    ['停用 code', db => db.wtCodes.delete('ops'), 'ops'],
  ]) {
    const db = memoryDB(), svc = await load('src/services/integrationService.js', db);
    setup(db);
    const body = wpsBody({ records: [{ ...batch.records[0], workTypeCode: code }] });
    await assert.rejects(svc.syncWorkHours({ id: 1 }, body, 'v12-bad-' + label), e => {
      assert.equal(e.code, 'INVALID_RECORD', label);
      assert.equal(e.status, 422, label);
      assert.equal(e.details.errors[0].field, 'workTypeCode', label);
      assert.equal(e.details.errors[0].index, 1, label);
      return true;
    });
    assert.equal(db.rows.length, 0, label + ' 整批拒绝不落库');
  }
});

test('V1.2-5 幂等：同一 Idempotency-Key 改 workTypeCode 触发 IDEMPOTENCY_CONFLICT', async () => {
  const db = memoryDB(), svc = await load('src/services/integrationService.js', db);
  await svc.syncWorkHours({ id: 1 }, batch, 'v12-idem');
  await assert.rejects(
    svc.syncWorkHours({ id: 1 }, wpsBody({ workTypeCode: 'dev' }), 'v12-idem'),
    { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(db.rows.length, 1, '新字段纳入 bodyHash，重放前即拦截，不重复落库');
});

test('V1.2-6 批次级非法编码：422 INVALID_RECORD 且不落库', async () => {
  const db = memoryDB(), svc = await load('src/services/integrationService.js', db);
  await assert.rejects(svc.syncWorkHours({ id: 1 }, wpsBody({ workTypeCode: 'nope' }), 'v12-batch-bad'), e => {
    assert.equal(e.code, 'INVALID_RECORD');
    assert.equal(e.status, 422);
    assert.equal(e.details.errors[0].index, 0);
    assert.equal(e.details.errors[0].field, 'workTypeCode');
    return true;
  });
  assert.equal(db.rows.length, 0);
});

test('V1.2-7 批次级 null / 空串视为未分类，记录级仍可覆盖为有效字典项', async () => {
  for (const v of [null, '']) {
    const db = memoryDB(), svc = await load('src/services/integrationService.js', db);
    const body = wpsBody({ workTypeCode: v, records: [
      { ...batch.records[0], hours: 1 },
      { ...batch.records[0], hours: 1, workTypeCode: 'mgmt' },
    ] });
    const res = await svc.syncWorkHours({ id: 1 }, body, 'v12-empty-' + String(v));
    assert.equal(res.accepted, 2);
    assert.deepEqual(db.rows.map(r => r.work_type_id), [null, 3]);
  }
});

/* ===================== QA 独立验证 · WPS V1.2（追加；既有 26 例断言与语义一律不改） ===================== */
/* 与工程师用例不同的组合：自定义 qaBody / 多记录 / 不同 Key，覆盖老脚本零变化、混合覆盖、
   停用与非法（含字典 id / 名称）、原子性、幂等三边界、既有护栏正交性、字典解析矩阵；
   末尾 QA-D* 为文档 / 源码文本契约断言。 */
const QA_DAY = payload.date;                  // '2026-01-12' < serverToday()（2026-12-11）
const QA_FUTURE = '2099-12-31';
const qaRec = (o = {}) => ({ username: 'qaUser', date: QA_DAY, hours: 2, ...o });
const qaBody = (o = {}) => ({ project: { projectId: 1 }, records: [qaRec()], ...o });
const qaLoad = db => load('src/services/integrationService.js', db);
const expectWorkType422 = (promise, check) => assert.rejects(promise, e => {
  assert.equal(e.code, 'INVALID_RECORD');
  assert.equal(e.status, 422);
  assert.equal(e.details.errors[0].field, 'workTypeCode');
  if (check) check(e);
  return true;
});

test('QA-1 老脚本零变化：响应 7 字段逐字段与 V1 一致，work_type_id 落 NULL', async () => {
  const db = memoryDB(), svc = await qaLoad(db);
  const body = { project: { projectId: 1 }, records: [
    { username: 'qaA', date: QA_DAY, hours: 3, taskDesc: '甲' },
    { username: 'qaB', date: QA_DAY, hours: 4 },
  ] };
  assert.ok(!('workTypeCode' in body) && !body.records.some(r => 'workTypeCode' in r), '请求体完全不含类型字段');
  const res = await svc.syncWorkHours({ id: 7 }, body, 'qa-legacy-1');
  assert.equal(res.code, 'OK');
  assert.equal(res.accepted, 2);
  assert.deepEqual(res.timesheetIds, [1, 2]);
  assert.equal(res.idempotencyKey, 'qa-legacy-1');
  assert.equal(res.duplicate, false);
  assert.equal(res.projectId, 1);
  assert.equal(res.projectName, '项目');
  assert.deepEqual(Object.keys(res),
    ['code', 'accepted', 'timesheetIds', 'idempotencyKey', 'duplicate', 'projectId', 'projectName'],
    'V1 响应字段集合与顺序零变化');
  assert.equal(db.rows.length, 2);
  assert.ok(db.rows.every(r => r.work_type_id === null), '不传任何类型 → NULL');
  assert.ok(db.rows.every(r => r.status === 'submitted'));
});

test('QA-2 批次 dev + 记录级「不写 / ops / null」三行逐行核对；另测记录级空串', async () => {
  {
    const db = memoryDB(), svc = await qaLoad(db);
    const body = qaBody({ workTypeCode: 'dev', records: [
      qaRec({ hours: 1 }),                        // 继承批次默认 dev=1
      qaRec({ hours: 1, workTypeCode: 'ops' }),   // 记录级覆盖 =2
      qaRec({ hours: 1, workTypeCode: null }),    // 显式未分类 =null
    ] });
    const res = await svc.syncWorkHours({ id: 1 }, body, 'qa-mix-1');
    assert.equal(res.accepted, 3);
    assert.deepEqual(db.rows.map(r => r.work_type_id), [1, 2, null]);
  }
  {
    const db = memoryDB(), svc = await qaLoad(db);
    const body = qaBody({ workTypeCode: 'mgmt', records: [
      qaRec({ hours: 1, workTypeCode: '' }),   // 空串 = null
      qaRec({ hours: 1 }),                    // 继承 mgmt=3
    ] });
    await svc.syncWorkHours({ id: 1 }, body, 'qa-mix-2');
    assert.deepEqual(db.rows.map(r => r.work_type_id), [null, 3]);
  }
});

test('QA-3 停用 / 非法 / 数字 id / 名称：记录级与批次级均 422 整批拒绝、零落库', async () => {
  const cases = [
    ['停用 ops', db => db.wtCodes.delete('ops'), 'ops'],
    ['未知编码', () => {}, 'nope'],
    ['数字字典 id', () => {}, 1],
    ['中文名称', () => {}, '研发'],
  ];
  for (const [label, mutate, v] of cases) {
    const db = memoryDB(), svc = await qaLoad(db);
    mutate(db);
    await expectWorkType422(
      svc.syncWorkHours({ id: 1 }, qaBody({ records: [qaRec({ workTypeCode: v })] }), 'qa-recbad-' + label),
      e => assert.equal(e.details.errors[0].index, 1, label));
    assert.equal(db.rows.length, 0, label + ' 记录级不落库');
    assert.ok(!db.queryLog.some(s => s.startsWith('INSERT INTO timesheets')), label);
  }
  for (const [label, mutate, v] of cases) {
    const db = memoryDB(), svc = await qaLoad(db);
    mutate(db);
    await expectWorkType422(
      svc.syncWorkHours({ id: 1 }, qaBody({ workTypeCode: v }), 'qa-batchbad-' + label),
      e => assert.equal(e.details.errors[0].index, 0, label));
    assert.equal(db.rows.length, 0, label + ' 批次级不落库');
    assert.ok(!db.queryLog.some(s => s.startsWith('INSERT INTO timesheets')), label);
  }
});

test('QA-4 原子性：前 2 条合法 + 第 3 条非法 → 整批不落库，project_members 与幂等记录均不写', async () => {
  const db = memoryDB(), svc = await qaLoad(db);
  const body = qaBody({ workTypeCode: 'dev', records: [
    qaRec({ hours: 1 }),
    qaRec({ hours: 1, workTypeCode: 'ops' }),
    qaRec({ hours: 1, workTypeCode: 'nope' }),
  ] });
  await expectWorkType422(svc.syncWorkHours({ id: 1 }, body, 'qa-atomic'), e => {
    assert.equal(e.details.errors.length, 1);
    assert.equal(e.details.errors[0].index, 3, '前两条已通过校验，卡在第 3 条');
  });
  assert.equal(db.rows.length, 0, '含 2 条合法记录也不落库');
  assert.ok(!db.queryLog.some(s => s.startsWith('INSERT INTO timesheets')));
  assert.ok(!db.queryLog.some(s => s.startsWith('INSERT IGNORE INTO project_members')), 'project_members 亦不写');
  assert.ok(!db.queryLog.some(s => s.startsWith('INSERT INTO sync_idempotency')), '纯 422 不占用幂等 Key');
});

test('QA-5 幂等边界：纯 422 可沿用原 Key / 已成功绑定换类型 409 / 同内容重放 duplicate', async () => {
  // ① 纯 422 → 修正编码后沿用同一 Key 成功（duplicate=false → 路由 201）
  {
    const db = memoryDB(), svc = await qaLoad(db), key = 'qa-idem-reuse';
    await expectWorkType422(svc.syncWorkHours({ id: 1 }, qaBody({ records: [qaRec({ workTypeCode: 'nope' })] }), key));
    assert.ok(!db.queryLog.some(s => s.startsWith('INSERT INTO sync_idempotency')), '422 不写幂等记录');
    db.queryLog.length = 0;
    const res = await svc.syncWorkHours({ id: 1 }, qaBody({ records: [qaRec({ workTypeCode: 'dev' })] }), key);
    assert.equal(res.code, 'OK');
    assert.equal(res.duplicate, false, 'false → 路由返回 201');
    assert.equal(res.idempotencyKey, key);
    assert.equal(db.rows.length, 1, '只落 1 批');
    assert.equal(db.rows[0].work_type_id, 1);
    assert.ok(db.queryLog.some(s => s.startsWith('INSERT INTO sync_idempotency')), '仅成功时写幂等记录');
  }
  // ② 已成功绑定某 Key 后换 workTypeCode → 409 IDEMPOTENCY_CONFLICT
  {
    const db = memoryDB(), svc = await qaLoad(db), key = 'qa-idem-conflict';
    await svc.syncWorkHours({ id: 1 }, qaBody({ records: [qaRec({ hours: 5 })] }), key);
    await assert.rejects(
      svc.syncWorkHours({ id: 1 }, qaBody({ workTypeCode: 'dev', records: [qaRec({ hours: 5 })] }), key),
      e => { assert.equal(e.code, 'IDEMPOTENCY_CONFLICT'); assert.equal(e.status, 409); return true; });
    assert.equal(db.rows.length, 1, '409 不重复入库');
  }
  // ③ 同 Key 同内容重放 → duplicate:true、不重复入库
  {
    const db = memoryDB(), svc = await qaLoad(db), key = 'qa-idem-replay';
    const body = qaBody({ workTypeCode: 'ops', records: [qaRec({ hours: 2, taskDesc: '重放' })] });
    const first = await svc.syncWorkHours({ id: 1 }, body, key);
    const replay = await svc.syncWorkHours({ id: 1 }, body, key);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.accepted, first.accepted);
    assert.deepEqual(replay.timesheetIds, first.timesheetIds);
    assert.equal(replay.idempotencyKey, key);
    assert.equal(db.rows.length, 1);
    assert.equal(db.rows[0].work_type_id, 2);
  }
});

test('QA-6 既有护栏未破：24h / 未来日期 / project_members / submitted 与类型字段正交', async () => {
  // 24h 合计超限（带与不带 workTypeCode 都拦截）
  for (const withType of [false, true]) {
    const db = memoryDB(), svc = await qaLoad(db);
    const body = qaBody({ ...(withType ? { workTypeCode: 'dev' } : {}),
      records: [qaRec({ hours: 10 }), qaRec({ hours: 10 }), qaRec({ hours: 10 })] });
    await assert.rejects(svc.syncWorkHours({ id: 1 }, body, 'qa-24h-' + withType), e => {
      assert.equal(e.code, 'HOURS_EXCEEDED'); assert.equal(e.status, 400); return true;
    });
    assert.equal(db.rows.length, 0);
  }
  // 未来日期仍校验（WPS 路径走 errors[].field='date' → 422 INVALID_RECORD）
  {
    const db = memoryDB(), svc = await qaLoad(db);
    await assert.rejects(
      svc.syncWorkHours({ id: 1 }, qaBody({ workTypeCode: 'ops', records: [qaRec({ date: QA_FUTURE })] }), 'qa-future'),
      e => { assert.equal(e.code, 'INVALID_RECORD'); assert.equal(e.details.errors[0].field, 'date'); return true; });
    assert.equal(db.rows.length, 0);
  }
  // 成功路径：project_members 仍写、状态仍 submitted
  {
    const db = memoryDB(), svc = await qaLoad(db);
    await svc.syncWorkHours({ id: 1 }, qaBody({ workTypeCode: 'dev' }), 'qa-members');
    assert.ok(db.queryLog.some(s => s.startsWith('INSERT IGNORE INTO project_members')));
    assert.equal(db.rows[0].status, 'submitted');
  }
  // 正交性：带类型 vs 不带类型，逐行除 work_type_id 外所有字段完全一致
  {
    const A = { db: memoryDB() }, B = { db: memoryDB() };
    A.svc = await qaLoad(A.db); B.svc = await qaLoad(B.db);
    const records = () => [
      { username: 'qaA', date: QA_DAY, hours: 5.5, taskDesc: '独立任务' },
      { username: 'qaB', date: QA_DAY, hours: 2 },
    ];
    await A.svc.syncWorkHours({ id: 9 }, qaBody({ records: records() }), 'qa-orth-A');
    await B.svc.syncWorkHours({ id: 9 }, qaBody({ workTypeCode: 'mgmt', records: records() }), 'qa-orth-B');
    assert.deepEqual(B.db.rows.map(r => r.work_type_id), [3, 3]);
    for (let i = 0; i < 2; i++) {
      const { work_type_id: _a, ...plain } = A.db.rows[i];
      const { work_type_id: _b, ...typed } = B.db.rows[i];
      assert.deepEqual(typed, plain, 'date/hours/content/user_id/project_id/status 不受类型影响');
    }
    assert.equal(B.db.rows[0].content, '独立任务');
    assert.equal(B.db.rows[1].content, '(WPS 同步)');
  }
});

test('QA-7 getEnabledWorkTypeIdByCode 返回矩阵 + 字典 SQL 参数化', async () => {
  const db = memoryDB(), calls = [], orig = db.prepare;
  db.prepare = sql => {
    const stmt = orig(sql);
    return sql.includes('FROM work_types')
      ? { ...stmt, get: async (...p) => { calls.push({ sql, p }); return stmt.get(...p); } }
      : stmt;
  };
  const wt = await load('src/services/workTypeService.js', db);
  assert.equal(await wt.getEnabledWorkTypeIdByCode('dev'), 1);
  assert.equal(await wt.getEnabledWorkTypeIdByCode('ops'), 2);
  assert.equal(await wt.getEnabledWorkTypeIdByCode('mgmt'), 3);
  assert.equal(await wt.getEnabledWorkTypeIdByCode('nope'), null, '未知编码 → null');
  assert.equal(await wt.getEnabledWorkTypeIdByCode(1), null, '数字（字典 id 不支持）→ null');
  assert.equal(await wt.getEnabledWorkTypeIdByCode('研发'), null, '名称 → null');
  db.wtCodes.delete('ops');
  assert.equal(await wt.getEnabledWorkTypeIdByCode('ops'), null, '停用 → null');
  assert.equal(calls.length, 7);
  assert.ok(calls.every(c => c.sql === 'SELECT id FROM work_types WHERE code = ? AND enabled = 1'),
    'SQL 固定且参数化，无字符串拼接');
  assert.ok(calls.every(c => c.p.length === 1 && typeof c.p[0] === 'string'), '入参恒为 1 个字符串');
  assert.deepEqual(calls.slice(0, 6).map(c => c.p[0]), ['dev', 'ops', 'mgmt', 'nope', '1', '研发']);
  assert.equal(calls[6].p[0], 'ops');
});

/* ---------- QA 独立 · 文档 / 源码文本契约断言 ---------- */
const qaRead = p => readFile(new URL('../' + p, import.meta.url), 'utf8');
const fence = (doc, from, lang = 'json') => {
  const s = doc.indexOf('```' + lang, doc.indexOf(from));
  const e = doc.indexOf('```', s + 3 + lang.length);
  return doc.slice(s + 3 + lang.length, e).trim();
};

test('QA-D1 integration-wps.md：V1.2 标题、字段表、示例 JSON 可解析、§9 版本、无过时结论', async () => {
  const doc = await qaRead('docs/integration-wps.md');
  assert.match(doc.split('\n')[0], /（V1\.2）/, '标题 V1.2');
  assert.ok(doc.includes('| `workTypeCode` | string | 否 |'), '批次级字段行');
  assert.ok(doc.includes('| `records[].workTypeCode` | string \\| null | 否 |'), '记录级字段行');
  const ft = doc.slice(doc.indexOf('**字段定义**'), doc.indexOf('**工时类型（V1.2）'));
  assert.ok(['`dev`', '`ops`', '`mgmt`'].every(x => ft.includes(x)), '字段表列出 3 个稳定编码');
  assert.match(ft, /显式 `null` 或 `""`/);
  assert.match(ft, /422/);
  // §3.2 请求体 JSON 可解析，且批次 / 记录级字段落位正确
  const req = JSON.parse(fence(doc, '### 3.2 请求体（JSON）'));
  assert.equal(req.workTypeCode, 'dev');
  assert.equal(req.records[1].workTypeCode, 'ops');
  assert.equal(req.records[0].workTypeCode, undefined, '首条继承批次默认');
  assert.equal(req.records[2].workTypeCode, undefined);
  // §3.3 / §3.4 / §3.5 响应示例的 JSON 对象部分亦可解析
  for (const marker of ['### 3.3 成功响应（首次写入）', '### 3.4 成功响应（幂等重放）', '### 3.5 失败响应']) {
    const raw = fence(doc, marker);
    assert.doesNotThrow(() => JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)), marker + ' 可解析');
  }
  // §9：V1.2 新增且 V1 / V1.1 保留
  assert.match(doc, /- V1\.2（2026-12-11）：/);
  assert.match(doc, /- V1（2026-09-09）：/);
  assert.match(doc, /- V1\.1（daylock 迭代边界说明）：/);
  // 全文无过时结论
  for (const stale of ['不改对接契约', '本同步接口**不新增字段', '接口不新增字段', 'WPS sync 不改写类型']) {
    assert.ok(!doc.includes(stale), '过时结论残留: ' + stale);
  }
  // §4 错误码表未把 INVALID_WORK_TYPE 引入 WPS 路径，且明确「不新增独立错误码」
  const sec4 = doc.slice(doc.indexOf('## 4. 错误码说明'), doc.indexOf('## 5.'));
  assert.ok(!sec4.includes('INVALID_WORK_TYPE'), 'WPS 错误码表不出现 INVALID_WORK_TYPE');
  assert.match(sec4, /本期\*\*不新增\*\*独立错误码/);
  assert.match(sec4, /422 `INVALID_RECORD`/);
});

test('QA-D2 §5.1 VBA 拼接按 VBA 规则（"" → "）还原后可 JSON.parse，含 V1.2 workTypeCode 行', async () => {
  const vb = fence(await qaRead('docs/integration-wps.md'), '### 5.1 VBA 宏（WPS 表格）', 'vb');
  const lines = vb.split('\n');
  const start = lines.findIndex(l => l.trim().startsWith('body = '));
  const end = lines.findIndex((l, i) => i > start && l.includes('Join(arr'));
  assert.ok(start >= 0 && end > start, '定位到 body 拼接段');
  const seg = lines.slice(start, end + 1);
  assert.equal(seg.length, 4, 'V1.2 body 拼接共 4 行（含新增 workTypeCode 行）');
  const parts = [], litRe = /"((?:[^"]|"")*)"/g;
  for (let i = 0; i < seg.length; i++) {
    const lits = [...seg[i].matchAll(litRe)].map(m => m[1].replace(/""/g, '"'));
    if (i === seg.length - 1) {
      assert.equal(lits.length, 3, '末行 = 前缀 + Join 分隔符 + 后缀');
      assert.equal(lits[1], ',', 'Join 分隔符为逗号');
      parts.push(lits[0], JSON.stringify({ employeeNo: 'E1001', date: '2026-09-08', hours: 8, taskDesc: '示例' }), lits[2]);
    } else parts.push(...lits);
  }
  assert.ok(parts.some(p => p.includes('"workTypeCode":"dev"')), '新增行按 VBA 规则还原出合法字段');
  const body = JSON.parse(parts.join(''));
  assert.equal(body.workTypeCode, 'dev');
  assert.equal(body.project.projectId, 12);
  assert.equal(body.records.length, 1);
  assert.equal(body.records[0].hours, 8);
});

test('QA-D3 §4 / Q9 / §9 幂等口径一致，且与源码「仅成功时写幂等」相符', async () => {
  const doc = await qaRead('docs/integration-wps.md');
  const src = await qaRead('src/services/integrationService.js');
  const sec4 = doc.slice(doc.indexOf('## 4. 错误码说明'), doc.indexOf('## 5.'));
  const q9 = doc.slice(doc.indexOf('**Q9：'), doc.indexOf('## 9. 变更记录'));
  const sec9 = doc.slice(doc.indexOf('## 9. 变更记录'));
  assert.match(sec4, /幂等 Key 可不变/);
  assert.match(sec4, /见 §8 Q9/);
  assert.match(q9, /仅在成功返回前才写入 `sync_idempotency`/);
  assert.match(q9, /修正编码后重发\*\*可沿用原 `Idempotency-Key`\*\*/);
  assert.match(q9, /仅当该 Key 此前已成功绑定过某个请求体时/);
  assert.match(q9, /409 `IDEMPOTENCY_CONFLICT`/);
  assert.match(sec9, /纯 422 失败不占用 Key、修正后可沿用原 Key/);
  assert.match(sec9, /已成功绑定过请求时，换类型编码 → 409 `IDEMPOTENCY_CONFLICT`/);
  // 源码事实：幂等写入在 response 构造之后、return 之前；422 抛错点早于幂等写入
  const iResp = src.indexOf('const response = {'), iIdem = src.indexOf('INSERT INTO sync_idempotency(idem_key'), iRet = src.indexOf('return response;');
  assert.ok(iResp > 0 && iIdem > iResp && iRet > iIdem, '仅成功返回前写 sync_idempotency');
  assert.ok(src.indexOf("throw err('INVALID_RECORD'") < iIdem, '422 早于幂等写入 → 回滚不占用 Key');
  assert.ok(src.indexOf("throw err('IDEMPOTENCY_CONFLICT'") < src.indexOf('// 2) 解析项目'), '409 重放检查在业务校验前');
});

test('QA-D4 architecture-v2.md:340 / CHANGELOG.md 口径 + 源码未改清单文本断言', async () => {
  const archLines = (await qaRead('docs/architecture-v2.md')).split('\n');
  const idx = archLines.findIndex(l => l.includes('**类型口径（'));
  assert.equal(idx + 1, 340, '类型口径段位于 :340');
  const line340 = archLines[idx];
  assert.match(line340, /WPS sync 自 V1\.2 起支持可选 `workTypeCode`/);
  assert.match(line340, /不传仍落 NULL/);
  assert.match(line340, /详见 `docs\/integration-wps\.md`（V1\.2）/);
  assert.ok(!line340.includes('WPS sync、seed、审核列表均不改写类型'), '旧「WPS sync 不改写类型」结论已移除');
  const ch = await qaRead('CHANGELOG.md');
  assert.match(ch, /WPS 同步接口 V1\.2 支持可选 `workTypeCode`/);
  assert.match(ch, /对接文档 `docs\/integration-wps\.md` 升级 V1\.2/);
  assert.ok(!/换内容.{0,8}必.{0,8}409/.test(ch), '无「换内容必 409」绝对化表述');
  // workTypeService 既有导出零改动（仅末尾追加 1 个导出）
  const wt = await qaRead('src/services/workTypeService.js');
  for (const sig of ['export async function listWorkTypes()', 'export async function resolveEnabledWorkTypeId(v)',
    'export function buildWorkTypeFilter(raw)', 'export async function getEnabledWorkTypeIdByCode(code)']) {
    assert.ok(wt.includes(sig), '既有导出存在: ' + sig);
  }
  assert.equal((wt.match(/export (async )?function/g) || []).length, 4, '既有 3 个导出 + 新增 1 个');
  // integrationService：响应对象 / 锁 / 24h / project_members / submitted 未改；INSERT 列序与参数新增列
  const src = await qaRead('src/services/integrationService.js');
  assert.match(src, /const response = \{\s*code: 'OK', accepted: ids\.length, timesheetIds: ids,\s*idempotencyKey: idempotencyKey \|\| null, duplicate: false,\s*projectId: proj\.id, projectName: proj\.name,\s*\};/);
  assert.match(src, /SELECT id FROM api_keys WHERE id = \? FOR UPDATE/);
  assert.match(src, /SELECT id FROM users WHERE id = \? FOR UPDATE/);
  assert.match(src, /INSERT IGNORE INTO project_members\(project_id,user_id\)/);
  assert.match(src, /'submitted'/);
  assert.match(src, /throw err\('HOURS_EXCEEDED'/);
  assert.match(src, /INSERT INTO timesheets\(user_id,dept_id,project_id,date,hours,content,work_type_id,status,/);
  assert.match(src, /insertTs\.run\(p\.userId, p\.deptId, proj\.id, p\.date, p\.hours, p\.content, p\.workTypeId, now, now, now\)/);
  assert.ok(!src.includes('INVALID_WORK_TYPE'), 'WPS 路径不引入 INVALID_WORK_TYPE');
  const route = await qaRead('src/routes/integration.js');
  assert.match(route, /const status = result\.duplicate \? 200 : 201/);
  assert.match(route, /data: result/);
});

test('QA-D5 已知文档瑕疵观察（信息性，V1 既有、非 V1.2 引入、不阻塞验收）', async () => {
  const vb = fence(await qaRead('docs/integration-wps.md'), '### 5.1 VBA 宏（WPS 表格）', 'vb');
  const arrLine = vb.split('\n').find(l => l.includes('arr(n) ='));
  const wtLine = vb.split('\n').find(l => l.includes('"""workTypeCode"'));
  // arr(n) 记录拼接沿用 V1 的 JS 风格 \" 转义（VBA 不认），严格按 VBA 还原会带反斜杠；
  // V1.2 新增的 workTypeCode 行使用标准 "" 转义，合法（见 QA-D2）。
  assert.ok(arrLine.includes('\\"'), 'V1 既有 arr 拼接含 \\" 写法');
  assert.ok(!wtLine.includes('\\"'), 'V1.2 新增行使用标准 VBA "" 转义');
  // CHANGELOG Fixed 节 V1 既有条目「同 Key 不同内容返回 409」未加限定，属历史机制描述
  assert.match(await qaRead('CHANGELOG.md'), /幂等重放前移到业务校验之前/);
});
