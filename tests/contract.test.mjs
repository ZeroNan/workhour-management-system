import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 合同模块批次 A（T01 + T02）基础用例：与 regressions.test.mjs 同款 vm 隔离装载，
// 不连生产库、不需要凭据；仅用内存桩观察 SQL、参数与错误码。
async function load(path, db, linkOverride) {
  // 两阶段装载：先创建整张依赖图的 SourceTextModule，再对根模块调一次 link()。
  // （在 linker 里递归 link 会让并发的 linker 请求触发 ERR_VM_MODULE_LINK_FAILURE。）
  const cache = new Map();
  const overrides = new Map();
  const synthetics = new Map();
  const overrideFor = (spec) => {
    if (!linkOverride) return undefined;
    if (!overrides.has(spec)) overrides.set(spec, linkOverride(spec) || undefined);
    return overrides.get(spec);
  };
  const isSynthetic = (spec) => spec === '../db.js' || spec.endsWith('config.js') || spec.startsWith('node:');
  async function collect(url) {
    if (cache.has(url.href)) return;
    const m = new vm.SourceTextModule(await readFile(url, 'utf8'), {
      identifier: url.href,
      initializeImportMeta: (meta) => { meta.url = url.href; },
    });
    cache.set(url.href, m);
    for (const spec of m.dependencySpecifiers) {
      if (overrideFor(spec) || isSynthetic(spec)) continue;
      await collect(new URL(spec, url.href));
    }
  }
  async function synthetic(spec) {
    if (synthetics.has(spec)) return synthetics.get(spec);
    let m;
    if (spec === '../db.js') {
      m = new vm.SyntheticModule(['default'], function () { this.setExport('default', db); });
    } else if (spec.endsWith('config.js')) {
      m = new vm.SyntheticModule(['config'], function () {
        this.setExport('config', { session: { cookieName: 'wtms_session' } });
      });
    } else {
      const ns = await import(spec);
      m = new vm.SyntheticModule(Object.keys(ns), function () {
        for (const k of Object.keys(ns)) this.setExport(k, ns[k]);
      });
    }
    synthetics.set(spec, m);
    return m;
  }
  const rootUrl = new URL('../' + path, import.meta.url);
  await collect(rootUrl);
  const root = cache.get(rootUrl.href);
  await root.link(async (specifier, parent) => {
    const ov = overrideFor(specifier);
    if (ov) return ov;
    if (isSynthetic(specifier)) return synthetic(specifier);
    return cache.get(new URL(specifier, parent.identifier).href);
  });
  await root.evaluate();
  return root.namespace;
}

const BITS = (o = {}) => ({ canView: 0, canEdit: 0, canUpload: 0, canFinance: 0, ...o });
const RAW = b => ({ can_view: b.canView, can_edit: b.canEdit, can_upload: b.canUpload, can_finance: b.canFinance });

function memoryDB() {
  const state = {
    permissions: new Map(),
    users: [
      { id: 1, username: 'admin', name: '管理员', role: 'admin', sort_order: 0, deptName: null },
      { id: 4, username: 'dev1', name: '员工', role: 'dev', sort_order: 10, deptName: '研发部' },
    ],
    contracts: [], invoices: [], payments: [], attachments: [], logs: [],
    updateChanges: 1, nextContractId: 1, nextLogId: 1, countTotal: 0, selectItems: [],
    handlers: [], nextAttachmentId: 1, nextInvoiceId: 1, nextPaymentId: 1,
  };
  const queryLog = [];
  async function handle(sql, p, kind) {
    const s = sql.replace(/\s+/g, ' ').trim();
    queryLog.push({ sql: s, p, kind });
    for (const h of state.handlers) {
      const out = h(s, p, kind, state);
      if (out && out.handled) return out.value;
    }
    const hit = (needle) => s.includes(needle);
    if (s.startsWith('SELECT can_view, can_edit, can_upload, can_finance FROM contract_permissions')) {
      return state.permissions.get(Number(p[0]));
    }
    if (s.startsWith('SELECT u.id, u.username') && hit('FROM users u LEFT JOIN departments d')) {
      return state.users.map(u => {
        const b = BITS();
        const row = state.permissions.get(u.id);
        return { ...u, sortOrder: u.sort_order, updatedAt: row ? '2026-01-01 09:00' : null, ...RAW(row ? {
          canView: row.can_view, canEdit: row.can_edit, canUpload: row.can_upload, canFinance: row.can_finance,
        } : b) };
      });
    }
    if (s.startsWith('SELECT id, username, name, role FROM users WHERE id = ?')) {
      return state.users.find(u => u.id === Number(p[0]));
    }
    if (s.startsWith('INSERT INTO contract_permissions')) {
      state.permissions.set(Number(p[0]), RAW({
        canView: p[1], canEdit: p[2], canUpload: p[3], canFinance: p[4],
      }));
      return { changes: 1, lastInsertRowid: Number(p[0]) };
    }
    if (s.startsWith('INSERT INTO contract_audit_log')) {
      const row = {
        id: state.nextLogId++, contract_id: p[0], action: p[1], target_type: p[2],
        target_id: p[3], actor_id: p[4], actor_at: p[5], detail: p[6],
      };
      state.logs.push(row);
      return { changes: 1, lastInsertRowid: row.id };
    }
    if (s.startsWith('SELECT COUNT(*) AS total FROM contract_audit_log')) {
      return { total: state.logs.filter(l => l.contract_id === Number(p[0])).length };
    }
    if (s.startsWith('SELECT l.id, l.contract_id AS contractId')) {
      const rows = state.logs.filter(l => l.contract_id === Number(p[0]))
        .sort((a, b) => b.id - a.id)
        .map(l => ({
          id: l.id, contractId: l.contract_id, action: l.action, targetType: l.target_type,
          targetId: l.target_id, actorId: l.actor_id, actorName: '员工', actorAt: l.actor_at, detail: l.detail,
        }));
      return rows.slice(Number(p[2]), Number(p[2]) + Number(p[1]));
    }
    if (s.startsWith('SELECT COUNT(*) AS total FROM contracts c')) return { total: state.countTotal };
    if (s.startsWith('SELECT c.id, c.name')) {
      if (s.includes('WHERE c.id = ?')) return state.selectItems.find(r => r.id === Number(p[0]));
      return state.selectItems;
    }
    if (s.startsWith('SELECT id FROM contracts WHERE contract_no = ?')) {
      return state.contracts.find(c => c.contract_no === p[0]
        && (p.length < 2 || c.id !== Number(p[1])));
    }
    if (s.startsWith('SELECT id, version FROM contracts WHERE id = ?')
      || s.startsWith('SELECT id FROM contracts WHERE id = ?')) {
      return state.contracts.find(c => c.id === Number(p[0]));
    }
    if (s.startsWith('INSERT INTO contracts')) {
      const row = {
        id: state.nextContractId++, name: p[0], contract_no: p[1], doc_no: p[2], amount: p[3],
        sign_date: p[4], start_date: p[5], end_date: p[6], party_a: p[7], party_b: p[8],
        remark: p[9], version: 1, created_by: p[10], created_at: p[11],
      };
      state.contracts.push(row);
      return { changes: 1, lastInsertRowid: row.id };
    }
    if (s.startsWith('UPDATE contracts SET name=?')) {
      if (state.updateChanges === 0) return { changes: 0 };
      const row = state.contracts.find(c => c.id === Number(p[12]));
      if (row) {
        Object.assign(row, { name: p[0], contract_no: p[1], doc_no: p[2], amount: p[3], version: row.version + 1 });
      }
      return { changes: 1 };
    }
    if (s.startsWith('SELECT c.amount,') && s.includes('AS invoiceDiff')) {
      const c = state.contracts.find(x => x.id === Number(p[0]));
      if (!c) return undefined;
      const inv = state.invoices.filter(x => x.contract_id === c.id).reduce((a, x) => a + Number(x.amount), 0);
      const pay = state.payments.filter(x => x.contract_id === c.id).reduce((a, x) => a + Number(x.amount), 0);
      return { amount: Number(c.amount), invoicedTotal: inv, paidTotal: pay,
        invoiceDiff: Number(c.amount) - inv, paymentDiff: Number(c.amount) - pay };
    }
    if (s.startsWith('SELECT (SELECT COUNT(*) FROM contract_invoices')) {
      return {
        invoices: state.invoices.filter(x => x.contract_id === Number(p[0])).length,
        payments: state.payments.filter(x => x.contract_id === Number(p[0])).length,
        attachments: state.attachments.filter(x => x.contract_id === Number(p[0])).length,
      };
    }
    if (s.startsWith('DELETE FROM contracts WHERE id = ?')) {
      const i = state.contracts.findIndex(c => c.id === Number(p[0]));
      if (i >= 0) state.contracts.splice(i, 1);
      return { changes: i >= 0 ? 1 : 0 };
    }
    throw Error('Unhandled ' + kind + ': ' + s);
  }
  return {
    state, queryLog,
    prepare: sql => Object.fromEntries(['get', 'all', 'run'].map(kind =>
      [kind, (...p) => handle(sql, p, kind)])),
    transaction: fn => async (...args) => fn(...args),
    /** 供 T03/T04 用例注入新表 SQL 的内存行为。 */
    addHandler: h => state.handlers.push(h),
  };
}

/** T03/T04 内存库：在批次 A 的 memoryDB 上追加附件/记录表行为。 */
function contractDB() {
  const db = memoryDB();
  db.state.contracts.push({ id: 1, name: '合同A', amount: 1000, contract_no: null, version: 1 });
  db.state.invoices.push({ id: 7, contract_id: 1, invoice_date: '2026-01-10', amount: 100, version: 1 });
  db.state.payments.push({
    id: 9, contract_id: 1, doc_no: '', amount: 200, payee_party: '', direction: null,
    payment_date: '2026-01-11', handed_to_finance: 0, finance_handed_at: null,
    finance_handed_by: null, version: 1,
  });
  let failInsert = false;
  db.addHandler((s, p, kind, state) => {
    const H = value => ({ handled: true, value });
    if (s.startsWith('SELECT id FROM contract_invoices WHERE id = ? AND contract_id = ?')) {
      return H(state.invoices.find(r => r.id === Number(p[0]) && r.contract_id === Number(p[1])));
    }
    if (s.startsWith('SELECT id FROM contract_payments WHERE id = ? AND contract_id = ?')) {
      return H(state.payments.find(r => r.id === Number(p[0]) && r.contract_id === Number(p[1])));
    }
    if (s.startsWith('SELECT * FROM contract_invoices WHERE id = ?')) {
      return H(state.invoices.find(r => r.id === Number(p[0]) && r.contract_id === Number(p[1])));
    }
    if (s.startsWith('SELECT * FROM contract_payments WHERE id = ?')) {
      return H(state.payments.find(r => r.id === Number(p[0]) && r.contract_id === Number(p[1])));
    }
    if (s.startsWith('SELECT id, contract_id AS contractId, invoice_date AS invoiceDate')) {
      return H(state.invoices.filter(r => r.contract_id === Number(p[0]))
        .sort((a, b) => b.invoice_date.localeCompare(a.invoice_date) || b.id - a.id)
        .map(r => ({ ...r, invoiceDate: r.invoice_date })));
    }
    if (s.startsWith('SELECT id, contract_id AS contractId, doc_no AS docNo')) {
      return H(state.payments.filter(r => r.contract_id === Number(p[0])
        && (p[1] === null || r.direction === p[1]))
        .sort((a, b) => b.payment_date.localeCompare(a.payment_date) || b.id - a.id)
        .map(r => ({ ...r, docNo: r.doc_no, payeeParty: r.payee_party,
          paymentDate: r.payment_date, handedToFinance: r.handed_to_finance,
          financeHandedAt: r.finance_handed_at, financeHandedBy: r.finance_handed_by })));
    }
    if (s.startsWith('INSERT INTO contract_invoices')) {
      if (failInsert) return H((() => { throw new Error('DB down'); })());
      const row = {
        id: state.nextInvoiceId++, contract_id: Number(p[0]), invoice_date: p[1],
        amount: Number(p[2]), remark: p[3], version: 1, handed_to_finance: 0,
      };
      state.invoices.push(row);
      return H({ changes: 1, lastInsertRowid: row.id });
    }
    if (s.startsWith('INSERT INTO contract_payments')) {
      const row = {
        id: state.nextPaymentId++, contract_id: Number(p[0]), doc_no: p[1], amount: Number(p[2]),
        payee_party: p[3], direction: p[4], payment_date: p[5], handed_to_finance: p[6],
        finance_handed_at: p[7], finance_handed_by: p[8], remark: p[9], version: 1,
      };
      state.payments.push(row);
      return H({ changes: 1, lastInsertRowid: row.id });
    }
    if (s.startsWith('UPDATE contract_invoices SET invoice_date=?')) {
      if (kind === 'get') return H(undefined);
      const row = state.invoices.find(r => r.id === Number(p[5]) && r.contract_id === Number(p[6]));
      if (!row || state.updateChanges === 0 || row.version !== Number(p[7])) return H({ changes: 0 });
      Object.assign(row, { invoice_date: p[0], amount: Number(p[1]), remark: p[2], version: row.version + 1 });
      return H({ changes: 1 });
    }
    if (s.startsWith('UPDATE contract_payments SET doc_no=?')) {
      const row = state.payments.find(r => r.id === Number(p[11]) && r.contract_id === Number(p[12]));
      if (!row || state.updateChanges === 0 || row.version !== Number(p[13])) return H({ changes: 0 });
      Object.assign(row, {
        doc_no: p[0], amount: Number(p[1]), payee_party: p[2], direction: p[3],
        payment_date: p[4], handed_to_finance: p[5], finance_handed_at: p[6],
        finance_handed_by: p[7], remark: p[8], version: row.version + 1,
      });
      return H({ changes: 1 });
    }
    if (s.startsWith('DELETE FROM contract_invoices WHERE id = ?')) {
      const i = state.invoices.findIndex(r => r.id === Number(p[0]));
      if (i >= 0) state.invoices.splice(i, 1);
      return H({ changes: i >= 0 ? 1 : 0 });
    }
    if (s.startsWith('DELETE FROM contract_payments WHERE id = ?')) {
      const i = state.payments.findIndex(r => r.id === Number(p[0]));
      if (i >= 0) state.payments.splice(i, 1);
      return H({ changes: i >= 0 ? 1 : 0 });
    }
    if (s.startsWith('SELECT id, contract_id AS contractId, category, invoice_id AS invoiceId')
      && s.includes('FROM contract_attachments')) {
      return H(state.attachments.filter(a => a.contract_id === Number(p[0]) && !a.deleted_at
        && (p.length < 2 || a.category === p[1]))
        .map(a => ({ ...a, originalName: a.original_name, storedName: a.stored_name,
          relPath: a.rel_path, sizeBytes: a.size_bytes, uploadedBy: a.uploaded_by,
          uploadedAt: a.uploaded_at })));
    }
    if (s.startsWith('SELECT id, contract_id AS contractId, original_name AS originalName')) {
      const a = state.attachments.find(x => x.id === Number(p[0])
        && x.contract_id === Number(p[1]) && !x.deleted_at);
      return H(a ? {
        id: a.id, contractId: a.contract_id, originalName: a.original_name,
        storedName: a.stored_name, relPath: a.rel_path, mime: a.mime, deletedAt: a.deleted_at,
      } : undefined);
    }
    if (s.startsWith('INSERT INTO contract_attachments')) {
      if (failInsert) return H((() => { throw new Error('DB down'); })());
      const row = {
        id: state.nextAttachmentId++, contract_id: Number(p[0]), category: p[1],
        invoice_id: p[2], payment_id: p[3], original_name: p[4], stored_name: p[5],
        rel_path: p[6], mime: p[7], size_bytes: p[8], sha256: p[9],
        uploaded_by: p[10], uploaded_at: p[11], deleted_at: null,
      };
      state.attachments.push(row);
      return H({ changes: 1, lastInsertRowid: row.id });
    }
    if (s.startsWith('UPDATE contract_attachments SET deleted_at = ?')
      && s.includes('AND category = ? AND')) {
      const col = s.includes('invoice_id = ?') ? 'invoice_id' : 'payment_id';
      const rows = state.attachments.filter(a => a.contract_id === Number(p[1])
        && a.category === p[2] && a[col] === Number(p[3]) && !a.deleted_at);
      if (kind !== 'run') return H(rows.map(r => ({ id: r.id })));
      for (const r of rows) r.deleted_at = p[0];
      return H({ changes: rows.length });
    }
    if (s.startsWith('SELECT id FROM contract_attachments WHERE contract_id = ? AND category = ?')) {
      const col = s.includes('invoice_id = ?') ? 'invoice_id' : 'payment_id';
      return H(state.attachments.filter(a => a.contract_id === Number(p[0])
        && a.category === p[1] && a[col] === Number(p[2]) && !a.deleted_at).map(r => ({ id: r.id })));
    }
    if (s.startsWith('UPDATE contract_attachments SET deleted_at = ?')
      && s.includes('WHERE id = ?')) {
      const a = state.attachments.find(x => x.id === Number(p[1])
        && x.contract_id === Number(p[2]) && !x.deleted_at);
      if (!a) return H({ changes: 0 });
      a.deleted_at = p[0];
      return H({ changes: 1 });
    }
    return { handled: false };
  });
  return { db, setFailInsert: v => { failInsert = v; } };
}

const GOOD = {
  name: '测试合同', contractNo: '', docNo: '', amount: '1000.50',
  signDate: '2026-01-12', startDate: '2026-01-01', endDate: '2026-12-01',
  partyA: '甲方单位', partyB: '乙方单位', remark: '备注',
};
const read = p => readFile(new URL('../' + p, import.meta.url), 'utf8');
const callMw = (mw, req) => new Promise(resolve => {
  mw(req, {}, e => resolve(e ? { error: e }
    : { next: true, perm: req.contractPerm, isAdmin: req.contractPermIsAdmin }));
});

/* ---------------- T01 基础设施 ---------------- */
test('C-01 ERR 追加 3 码且既有码语义不变；FAIL_TOO_LARGE 等不触发未注册错误', async () => {
  const { ERR, err, wrap } = await load('src/utils/http.js', {});
  for (const [name, status] of [['DUPLICATE_CONTRACT_NO', 400], ['INVALID_ATTACHMENT', 400], ['FILE_TOO_LARGE', 413]]) {
    assert.equal(ERR[name].status, status);
    assert.equal(ERR[name].code, name);
    assert.equal(err(name).status, status);
  }
  assert.equal(ERR.STATE_CONFLICT.status, 409);
  assert.equal(ERR.REFERENCED.status, 409);
  assert.equal(ERR.FUTURE_DATE.status, 400);
  assert.equal(ERR.PAYLOAD_TOO_LARGE.status, 413);
  assert.equal(ERR.DAY_NOT_EDITABLE.status, 409, '既有 daylock 码零改动');
  const wrapped = wrap(async () => { throw err('DUPLICATE_CONTRACT_NO', '重复'); });
  const e = await new Promise(resolve => wrapped({}, {}, resolve));
  assert.equal(e.code, 'DUPLICATE_CONTRACT_NO');
});

test('C-02 迁移与 init 的 6 张表 DDL 一致、幂等且不含数据改写；依赖/脚本挂载/备份就绪', async () => {
  const mig = await read('scripts/migrate-contract.sql');
  const init = await read('scripts/init.sql');
  const tables = ['contract_permissions', 'contracts', 'contract_invoices', 'contract_payments', 'contract_attachments', 'contract_audit_log'];
  for (const t of tables) {
    assert.match(mig, new RegExp('CREATE TABLE IF NOT EXISTS ' + t + ' \\('));
    assert.match(init, new RegExp('CREATE TABLE IF NOT EXISTS ' + t + ' \\('));
  }
  assert.equal((mig.match(/^CREATE TABLE IF NOT EXISTS/gm) || []).length, 6);
  assert.doesNotMatch(mig, /^\s*(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/im, '只建表不迁文件/不改写数据');
  assert.match(mig, /ON DELETE RESTRICT/);
  assert.match(mig, /uk_contract_no  UNIQUE/);
  assert.ok(!/FOREIGN KEY \(invoice_id\)|FOREIGN KEY \(payment_id\)|fk_cal_contract/.test(mig), '悬挂引用与日志不设 FK');
  const server = await read('server.js');
  assert.ok(server.indexOf("import contractRoutes from './src/routes/contracts.js';") > 0);
  assert.ok(server.indexOf("app.use('/api/contracts', contractRoutes)") < server.indexOf("app.use('/api', notFoundHandler)"));
  assert.ok(server.indexOf("app.use('/api/contracts', contractRoutes)") < server.indexOf("app.use(express.static('public'))"));
  assert.match(await read('scripts/backup.sh'), /data\/contracts/);
  assert.match(await read('scripts/backup.sh'), /wtms_contracts_/);
  const release = await read('scripts/deploy/release-contract.sh');
  for (const token of ['--exclude data/', 'npm install --omit=dev', 'migrate-contract.sql', 'chown', 'systemctl restart workhour', '--delete']) {
    assert.ok(release.includes(token), '发版脚本缺: ' + token);
  }
  assert.match(await read('package.json'), /"multer": "\^2\.0\.2"/);
  assert.match(await read('package-lock.json'), /"node_modules\/multer"/);
});

/* ---------------- T02 权限 ---------------- */
test('C-03 权限中间件：admin 短路全权、隐含 VIEW、缺码 403、跨请求零缓存', async () => {
  const db = memoryDB();
  const { requireContractPerm, requireContractAdmin } = await load('src/middleware/contractPerm.js', db);
  const admin = await callMw(requireContractPerm('VIEW', 'EDIT', 'UPLOAD', 'FINANCE'), { user: { id: 1, role: 'admin' } });
  assert.deepEqual(admin.perm, { view: 1, edit: 1, upload: 1, finance: 1 });
  assert.equal(admin.isAdmin, true);
  assert.equal(db.queryLog.length, 0, 'admin 不查权限表');
  assert.equal((await callMw(requireContractAdmin, { user: { id: 4, role: 'dev' } })).error.code, 'FORBIDDEN');
  assert.equal((await callMw(requireContractAdmin, { user: { id: 1, role: 'admin' } })).next, true);
  assert.equal((await callMw(requireContractPerm('VIEW'), { user: null })).error.code, 'UNAUTHORIZED');

  const dev = () => ({ user: { id: 4, role: 'dev' } });
  assert.equal((await callMw(requireContractPerm('VIEW'), dev())).error.code, 'FORBIDDEN', '无行 = 全 0');
  db.state.permissions.set(4, RAW(BITS({ canUpload: 1 })));
  const up = await callMw(requireContractPerm('VIEW', 'UPLOAD'), dev());
  assert.equal(up.next, true);
  assert.equal(up.perm.view, 1, 'UPLOAD 隐含 VIEW');
  assert.equal(up.perm.finance, 0);
  assert.equal((await callMw(requireContractPerm('FINANCE'), dev())).error.code, 'FORBIDDEN');
  db.state.permissions.set(4, RAW(BITS()));
  assert.equal((await callMw(requireContractPerm('VIEW'), dev())).error.code, 'FORBIDDEN', '改授权后下一次请求即失效（零缓存）');
  // 单次请求内已有 contractPerm 时复用，不重复读表
  const before = db.queryLog.length;
  const reused = await callMw(requireContractPerm('VIEW'), { ...dev(), contractPerm: { view: 1, edit: 0, upload: 0, finance: 0 } });
  assert.equal(reused.next, true);
  assert.equal(db.queryLog.length, before);
});

test('C-04 授权写入：四 0/1 严格校验、NOT_FOUND、UPSERT 与 permission.grant 前后权限位留痕', async () => {
  const db = memoryDB();
  const svc = await load('src/services/contractPermissionService.js', db);
  await assert.rejects(svc.grant(4, { canView: 1 }, 1), { code: 'VALIDATION_ERROR' });
  await assert.rejects(svc.grant(4, BITS({ canView: 2 }), 1), { code: 'VALIDATION_ERROR' });
  await assert.rejects(svc.grant(999, BITS(), 1), { code: 'NOT_FOUND' });
  const r = await svc.grant(4, BITS({ canEdit: 1, canFinance: 1 }), 1);
  assert.equal(r.effective.view, 1);
  assert.equal(r.effective.finance, 1);
  const g = db.state.logs.find(l => l.action === 'permission.grant');
  assert.equal(g.contract_id, null, '授权变更 contract_id 为 NULL');
  assert.equal(g.actor_id, 1);
  assert.equal(g.target_type, 'permission');
  const d = JSON.parse(g.detail);
  assert.equal(d.targetUserId, 4);
  assert.deepEqual(d.before, BITS());
  assert.deepEqual(d.after, BITS({ canEdit: 1, canFinance: 1 }));
  const r2 = await svc.grant(4, BITS(), 1);
  assert.equal(r2.effective.view, 0);
  const d2 = JSON.parse(db.state.logs.filter(l => l.action === 'permission.grant').pop().detail);
  assert.deepEqual(d2.before, BITS({ canEdit: 1, canFinance: 1 }));
  assert.deepEqual(d2.after, BITS());
  const list = await svc.listPermissions();
  assert.equal(list.length, 2);
  assert.deepEqual(list.find(x => x.role === 'admin').effective, { view: 1, edit: 1, upload: 1, finance: 1 });
  assert.equal(list.find(x => x.id === 4).deptName, '研发部');
  assert.equal((await svc.effectivePerms({ id: 1, role: 'admin' })).isAdmin, true);
});

/* ---------------- T02 主数据 / 校验 / 乐观锁 ---------------- */
test('C-05 主数据校验：日期/金额/编号口径、空串存 NULL、合同编号唯一、公文编号可重复', async () => {
  const db = memoryDB();
  const svc = await load('src/services/contractService.js', db);
  const r = await svc.create(GOOD, 4);
  assert.deepEqual(r, { id: 1, version: 1 });
  assert.equal(db.state.contracts[0].contract_no, null);
  assert.equal(db.state.contracts[0].doc_no, null);
  assert.equal(db.state.contracts[0].created_by, 4, '操作人取 req.user.id');
  assert.equal(db.state.logs[0].action, 'contract.create');
  for (const [patch, code] of [
    [{ amount: '-1' }, 'VALIDATION_ERROR'], [{ amount: '1e3' }, 'VALIDATION_ERROR'],
    [{ amount: '1.234' }, 'VALIDATION_ERROR'], [{ amount: '0' }, 'VALIDATION_ERROR'],
    [{ name: '' }, 'VALIDATION_ERROR'], [{ partyA: '' }, 'VALIDATION_ERROR'],
    [{ signDate: '2026-02-30' }, 'VALIDATION_ERROR'], [{ startDate: '2026-06-01', endDate: '2026-01-01' }, 'VALIDATION_ERROR'],
    [{ signDate: '2099-12-31' }, 'FUTURE_DATE'], [{ endDate: '2099-12-31' }, 'FUTURE_DATE'],
  ]) {
    await assert.rejects(svc.create({ ...GOOD, ...patch }, 4), { code }, JSON.stringify(patch));
  }
  await svc.create({ ...GOOD, contractNo: 'HT-001', docNo: 'GW-001' }, 4);
  await assert.rejects(svc.create({ ...GOOD, contractNo: 'HT-001' }, 4), { code: 'DUPLICATE_CONTRACT_NO' });
  await svc.create({ ...GOOD, docNo: 'GW-001' }, 4); // 公文编号不强制唯一
  assert.equal(db.state.contracts.length, 3);
});

test('C-06 唯一筛选构造器 + 分页 + 导出全量：参数化白名单、total 为筛选全量、导出无 LIMIT', async () => {
  const db = memoryDB();
  const svc = await load('src/services/contractService.js', db);
  const f = svc.buildContractFilter({ name: 'a%_', contractNo: 'HT', signDateFrom: '2026-01-01',
    amountMin: '10.5', evil: 'x; DROP TABLE contracts' });
  assert.equal(f.params.length, 4);
  assert.deepEqual(f.params.slice(0, 2), ['%a\\%\\_%', '%HT%']);
  assert.ok(!f.where.includes('DROP'));
  assert.ok(f.where.includes('c.name LIKE ?') && f.where.includes('c.amount >= ?'));
  assert.throws(() => svc.buildContractFilter({ amountMin: '-1' }), { code: 'VALIDATION_ERROR' });
  assert.throws(() => svc.buildContractFilter({ signDateTo: '2026-02-30' }), { code: 'VALIDATION_ERROR' });
  assert.deepEqual(svc.FILTER_KEYS.length, 9);

  db.state.countTotal = 37;
  db.state.selectItems = [{ id: 1, name: 'A', version: 1 }];
  const list = await svc.listPaged({ page: 2, pageSize: 5, name: 'A' });
  assert.equal(list.total, 37, 'total = 筛选全量');
  assert.equal(list.page, 2);
  assert.equal(list.pageSize, 5);
  const listSql = db.queryLog.filter(q => q.sql.startsWith('SELECT c.id, c.name')).pop();
  assert.ok(listSql.sql.includes('LIMIT ? OFFSET ?'));
  assert.ok(listSql.sql.endsWith('ORDER BY c.sign_date DESC, c.id DESC LIMIT ? OFFSET ?'));
  assert.equal(listSql.p[0], '%A%');
  assert.equal(listSql.p[1], 5);
  assert.equal(listSql.p[2], 5);
  const exp = await svc.exportAll({ name: 'A' });
  assert.equal(exp.items.length, exp.total, 'AC-08 导出条数等于总数');
  assert.ok(exp.generatedAt);
  const expSql = db.queryLog.filter(q => q.sql.startsWith('SELECT c.id, c.name')).pop();
  assert.ok(!expSql.sql.includes('LIMIT'), '导出不带 LIMIT/OFFSET');
  assert.ok(expSql.sql.includes('WHERE c.name LIKE ?'), '与列表共用同一构造器');
  assert.equal(expSql.p[0], '%A%');
  const src = await read('src/services/contractService.js');
  assert.equal((src.match(/export function buildContractFilter/g) || []).length, 1, '筛选构造器唯一');
  for (const bad of [{ page: 0 }, { page: 1.5 }, { pageSize: 101 }, { pageSize: 'x' }]) {
    await assert.rejects(svc.listPaged(bad), { code: 'VALIDATION_ERROR' });
  }
  assert.equal((await svc.listPaged({})).pageSize, 20);
  assert.equal((await svc.listPaged({})).page, 1);
});

test('C-07 汇总 SQL 聚合、详情 expectedVersion、乐观锁 STATE_CONFLICT 与关联删除 REFERENCED', async () => {
  const db = memoryDB();
  const svc = await load('src/services/contractService.js', db);
  const { id } = await svc.create({ ...GOOD, amount: '1000.00' }, 4);
  db.state.selectItems = [{ id, amount: 1000, invoicedTotal: 300, paidTotal: 450, version: 1, partyA: '甲方单位', partyB: '乙方单位' }];
  const detail = await svc.getById(id);
  assert.equal(detail.version, 1);
  assert.equal(detail.expectedVersion, 1, 'Q-01 expectedVersion 随 GET 返回');
  assert.equal(detail.invoiceDiff, 700);
  db.state.invoices.push({ contract_id: id, amount: 300 });
  db.state.payments.push({ contract_id: id, amount: 450 });
  assert.deepEqual(await svc.summary(id), {
    amount: 1000, invoicedTotal: 300, paidTotal: 450, invoiceDiff: 700, paymentDiff: 550,
  });

  await assert.rejects(svc.update(id, GOOD, undefined, 4), { code: 'VALIDATION_ERROR' });
  await assert.rejects(svc.update(999, GOOD, 1, 4), { code: 'NOT_FOUND' });
  db.state.updateChanges = 0;
  await assert.rejects(svc.update(id, GOOD, 1, 4), { code: 'STATE_CONFLICT' });
  db.state.updateChanges = 1;
  assert.deepEqual(await svc.update(id, GOOD, 1, 4), { ok: true, version: 2 });
  assert.ok(db.state.logs.some(l => l.action === 'contract.update'));

  await assert.rejects(svc.remove(id, 4), { code: 'REFERENCED' }, '开票记录关联');
  db.state.invoices.length = 0;
  db.state.payments.length = 0;
  db.state.attachments.push({ contract_id: id, deleted_at: '2026-01-02 10:00' });
  await assert.rejects(svc.remove(id, 4), { code: 'REFERENCED' }, '软删附件行仍受 FK RESTRICT 约束');
  db.state.attachments.length = 0;
  assert.deepEqual(await svc.remove(id, 4), { ok: true });
  const del = db.state.logs.find(l => l.action === 'contract.delete');
  assert.equal(del.contract_id, id, '合同删除后日志留存');
});

test('C-08 操作日志：统一动作字典、按合同倒序分页、分页参数非法 400', async () => {
  const db = memoryDB();
  const audit = await load('src/services/contractAuditService.js', db);
  assert.equal(audit.ACTION.CONTRACT_CREATE, 'contract.create');
  assert.equal(audit.ACTION.PERMISSION_GRANT, 'permission.grant');
  assert.equal(audit.ACTION.ATTACHMENT_UPLOAD, 'attachment.upload');
  await assert.rejects(audit.log({ action: 'nope', targetType: 'contract', actorId: 1 }), { code: 'VALIDATION_ERROR' });
  await assert.rejects(audit.log({ action: audit.ACTION.CONTRACT_CREATE, targetType: 'nope', actorId: 1 }), { code: 'VALIDATION_ERROR' });
  for (let i = 0; i < 3; i++) {
    await audit.log({ contractId: 1, action: audit.ACTION.CONTRACT_UPDATE, targetType: 'contract',
      targetId: 1, actorId: 4, detail: { after: { amount: '10.00' } } });
  }
  const r = await audit.listByContract(1, { page: 1, pageSize: 2 });
  assert.equal(r.total, 3);
  assert.equal(r.items.length, 2);
  assert.equal(r.items[0].id, 3, '倒序');
  assert.equal(r.items[0].actorName, '员工');
  await assert.rejects(audit.listByContract(1, { pageSize: 101 }), { code: 'VALIDATION_ERROR' });
  assert.equal((await audit.listByContract(1, {})).pageSize, 20);
});

/* ---------------- 路由装配与零回归边界 ---------------- */
test('C-09 路由装配：§4.1/§4.2 路由齐全、权限链正确、无会报错的占位路由', async () => {
  const db = memoryDB();
  const registered = [];
  const Router = () => {
    const push = (method) => (path, ...handlers) => registered.push({ method, path, handlers });
    return { use: push('use'), get: push('get'), post: push('post'), put: push('put'), delete: push('delete') };
  };
  const stub = new vm.SyntheticModule(['Router'], function () { this.setExport('Router', Router); });
  const multerStub = new vm.SyntheticModule(['default'], function () {
    const m = () => ({ array: () => (_req, _res, next) => next() });
    m.diskStorage = () => ({});
    m.MulterError = class MulterError extends Error {};
    this.setExport('default', m);
  });
  await load('src/routes/contracts.js', db, s => {
    if (s === 'express') return stub;
    if (s === 'multer') return multerStub;
    return undefined;
  });
  const get = p => registered.find(r => r.method === 'get' && r.path === p);
  assert.ok(registered.find(r => r.method === 'use' && typeof r.path === 'function'), 'router.use(requireAuth)');
  for (const p of ['/permissions/me', '/permissions', '/export', '/', '/:id/summary', '/:id/audit-log', '/:id']) {
    assert.ok(get(p), '缺路由 GET ' + p);
  }
  assert.ok(registered.find(r => r.method === 'put' && r.path === '/permissions/:userId'));
  assert.ok(registered.find(r => r.method === 'post' && r.path === '/'));
  assert.ok(registered.find(r => r.method === 'put' && r.path === '/:id'));
  assert.ok(registered.find(r => r.method === 'delete' && r.path === '/:id'));
  assert.ok(registered.indexOf(get('/export')) < registered.indexOf(get('/:id')), '/export 必须先于 /:id');
  assert.equal(get('/permissions/me').handlers.length, 1, '登录即可（wrap）');
  assert.equal(get('/permissions').handlers.length, 2, 'admin + wrap');
  assert.ok(get('/').handlers.length === 2);
  // 批次 B：附件段与记录段已落在 §4.2 路由之后，不与 /:id 等既有路径冲突
  for (const [method, p] of [
    ['get', '/:id/attachments'], ['post', '/:id/attachments'],
    ['get', '/:id/attachments/:aid'], ['delete', '/:id/attachments/:aid'],
    ['get', '/:id/invoices'], ['post', '/:id/invoices'],
    ['put', '/:id/invoices/:iid'], ['delete', '/:id/invoices/:iid'],
    ['get', '/:id/payments'], ['post', '/:id/payments'],
    ['put', '/:id/payments/:pid'], ['delete', '/:id/payments/:pid'],
  ]) {
    assert.ok(registered.find(r => r.method === method && r.path === p), `缺 ${method.toUpperCase()} ${p}`);
  }
  const upload = registered.find(r => r.method === 'post' && r.path === '/:id/attachments');
  assert.equal(upload.handlers.length, 3, '权限先行 → multer → wrap');
  assert.ok(registered.indexOf(get('/:id')) < registered.indexOf(get('/:id/attachments')));
  const src = await read('src/routes/contracts.js');
  assert.match(src, /§4\.3 附件段/);
  assert.match(src, /§4\.4 开票 \/ 收付款记录段/);
  assert.ok(!/TODO|pass\b|not implemented/i.test(src));

  // 真实 handler 链：GET /permissions/me 零缓存返回有效位；GET / 无 VIEW 被 403
  const runChain = (handlers, req) => new Promise(resolve => {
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
  const adminReq = { user: { id: 1, role: 'admin' }, body: {}, query: {}, params: {} };
  assert.deepEqual((await runChain(get('/permissions/me').handlers, adminReq)).body.perms,
    { view: 1, edit: 1, upload: 1, finance: 1 });
  assert.equal((await runChain(get('/').handlers, { user: { id: 4, role: 'dev' }, query: {}, body: {}, params: {} })).error.code,
    'FORBIDDEN');
});

test('C-10 零回归边界：现有接口/表/回归用例文件未被改写', async () => {
  const http = await read('src/utils/http.js');
  for (const code of ['UNAUTHORIZED', 'FORBIDDEN', 'SELF_AUDIT_FORBIDDEN', 'NOT_FOUND', 'STATE_CONFLICT',
    'REFERENCED', 'DAY_NOT_EDITABLE', 'VALIDATION_ERROR', 'INVALID_WORK_TYPE', 'FUTURE_DATE',
    'HOURS_EXCEEDED', 'NOT_MEMBER', 'DUPLICATE_NAME', 'DUPLICATE_USERNAME', 'PAYLOAD_TOO_LARGE', 'INTERNAL']) {
    assert.ok(http.includes(code + ':'), '既有错误码丢失: ' + code);
  }
  const server = await read('server.js');
  for (const mount of ["app.use('/api/auth', authRoutes)", "app.use('/api/users', requireAuth, userRoutes)",
    "app.use('/api/integrations', integrationRoutes)", "app.use(express.json())", 'app.use(sessionParser)']) {
    assert.ok(server.includes(mount), '既有装配被改: ' + mount);
  }
  const auth = await read('src/routes/auth.js');
  assert.match(auth, /router\.get\('\/me'/);
  const mig = await read('scripts/migrate-contract.sql');
  assert.ok(!/ALTER TABLE|CREATE TABLE IF NOT EXISTS users|CREATE TABLE IF NOT EXISTS timesheets/.test(mig),
    '不改任何现有表');
  const init = await read('scripts/init.sql');
  assert.ok(init.indexOf('CREATE TABLE IF NOT EXISTS contract_permissions') > init.indexOf('CREATE TABLE'),
    '新 DDL 追加在现有段之后');
});

/* ---------------- 批次 B：T03 附件链路 ---------------- */
test('C-11 contractFile：危险类型黑名单 / 原始名清洗 / 随机路径 / RFC 5987 / 预览策略', async () => {
  const cf = await load('src/utils/contractFile.js', {});
  for (const [name, mime] of [['a.exe', 'application/octet-stream'], ['a.pdf.html', 'application/pdf'],
    ['a.svg', 'image/svg+xml'], ['a.php', ''], ['a.js', 'text/plain'], ['a.txt', 'text/html'],
    ['a.pdf', 'application/javascript']]) {
    assert.equal(cf.isDangerousFile(name, mime), true, `应拒 ${name} ${mime}`);
  }
  for (const [name, mime] of [['a.pdf', 'application/pdf'], ['凭证.xlsx', 'application/octet-stream'],
    ['扫描.png', 'image/png'], ['合同.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']]) {
    assert.equal(cf.isDangerousFile(name, mime), false, `A-01 不设格式白名单: ${name}`);
  }
  const cn = cf.cleanOriginalName('C:\\tmp/../\r\n"合同"\'.pdf');
  assert.ok(!/[\r\n"'`\\/]/.test(cn));
  assert.ok(cn.length > 0 && cn.length <= 255);
  assert.equal(cf.cleanOriginalName(''), 'file');
  const rn = cf.randomStoredName();
  assert.match(rn, /^[a-f0-9]{48}$/);
  assert.equal(cf.makeRelPath(3, rn), `contracts/3/${rn}`);
  assert.throws(() => cf.absFromRelPath('../../etc/passwd'), { code: 'INVALID_ATTACHMENT' });
  assert.ok(cf.absFromRelPath(cf.makeRelPath(3, rn)).endsWith(`contracts/3/${rn}`));
  const cd = cf.contentDisposition('合同 "A".pdf', false);
  assert.ok(cd.startsWith('attachment;'));
  assert.ok(cd.includes("filename*=UTF-8''"));
  assert.ok(!/[\r\n]/.test(cd));
  assert.equal(cf.downloadHeaders('application/pdf', 'a.pdf').inline, true, 'PDF 默认 inline');
  assert.equal(cf.downloadHeaders('application/pdf', 'a.pdf', true).inline, false, '?download=1 强制下载');
  assert.equal(cf.downloadHeaders('image/png', 'a.png').inline, false);
  assert.equal(cf.safeMime('text/html'), 'application/octet-stream');
  assert.equal(cf.CATEGORIES.invoice_pdf.requiresFinance, true);
  assert.equal(cf.CATEGORIES.payment_voucher.refKey, 'paymentId');
  assert.equal(cf.requiresFinance('contract_file'), false);
  assert.equal(cf.MAX_FILE_BYTES, 20 * 1024 * 1024);
  assert.equal(cf.MAX_FILES, 20);
  assert.equal(cf.MAX_BODY_BYTES, 200 * 1024 * 1024);
});

test('C-12 upload 中间件：20MB/20 文件/200MB 限额、MulterError 映射、权限先行', async () => {
  let opts = null, storageOpts = null, field = null, parseError = null, partialFiles = [];
  const unlinks = [];
  class MulterError extends Error { constructor(code) { super(code); this.code = code; } }
  const m = (o) => {
    opts = o;
    return { array: f => { field = f; return (req, _res, next) => {
      if (partialFiles.length) req.files = partialFiles;
      next(parseError);
    }; } };
  };
  m.diskStorage = o => { storageOpts = o; return {}; };
  m.MulterError = MulterError;
  const stub = new vm.SyntheticModule(['default'], function () { this.setExport('default', m); });
  const fpStub = new vm.SyntheticModule(['mkdir', 'unlink'], function () {
    this.setExport('mkdir', async () => {});
    this.setExport('unlink', async p => { unlinks.push(p); });
  });
  const db = memoryDB();
  const up = await load('src/middleware/upload.js', db, s => {
    if (s === 'multer') return stub;
    if (s === 'node:fs/promises') return fpStub;
    return undefined;
  });
  assert.equal(opts.limits.fileSize, 20 * 1024 * 1024);
  assert.equal(opts.limits.files, 20);
  assert.equal(field, 'files');
  assert.ok(storageOpts.destination && storageOpts.filename, 'diskStorage 临时区');
  // fileFilter 黑名单
  const blocked = await new Promise(resolve => opts.fileFilter({}, { originalname: 'a.exe', mimetype: 'application/octet-stream' }, e => resolve(e)));
  assert.equal(blocked.code, 'INVALID_ATTACHMENT');
  assert.equal(up.mapUploadError(new MulterError('LIMIT_FILE_SIZE')).code, 'FILE_TOO_LARGE');
  assert.equal(up.mapUploadError(new MulterError('LIMIT_FILE_COUNT')).code, 'PAYLOAD_TOO_LARGE');
  assert.equal(up.mapUploadError(new MulterError('LIMIT_PART_COUNT')).code, 'PAYLOAD_TOO_LARGE');
  const sizeErr = await new Promise(resolve => up.checkUploadSize({ headers: { 'content-length': String(201 * 1024 * 1024) } }, {}, resolve));
  assert.equal(sizeErr.code, 'PAYLOAD_TOO_LARGE');
  assert.equal(await new Promise(resolve => up.checkUploadSize({ headers: { 'content-length': '1024' } }, {}, resolve)), undefined);
  // 权限先行：仅 dev 且无权限 → 不进入 multer
  assert.equal((await callMw(up.requireUploadPerm, { user: { id: 4, role: 'dev' }, query: {} })).error.code, 'FORBIDDEN');
  db.state.permissions.set(4, RAW(BITS({ canUpload: 1 })));
  const fin = await callMw(up.requireUploadPerm, { user: { id: 4, role: 'dev' }, query: { category: 'invoice_pdf' } });
  assert.equal(fin.error.code, 'FORBIDDEN', '发票/凭证需 UPLOAD + FINANCE');
  assert.ok(db.queryLog.length > 0, '权限中间件先于 multer 读表');
  db.state.permissions.set(4, RAW(BITS({ canUpload: 1, canFinance: 1 })));
  assert.equal((await callMw(up.requireUploadPerm, { user: { id: 4, role: 'dev' }, query: { category: 'invoice_pdf' } })).next, true);
  assert.equal((await callMw(up.requireUploadPerm, { user: { id: 1, role: 'admin' }, query: { category: 'payment_voucher' } })).next, true);
  // 整体请求体超限在 multer 之前短路；解析失败清掉部分临时文件
  const bodyErr = await new Promise(resolve => up.parseUpload({ headers: { 'content-length': String(201 * 1024 * 1024) } }, {}, resolve));
  assert.equal(bodyErr.code, 'PAYLOAD_TOO_LARGE');
  parseError = new MulterError('LIMIT_FILE_SIZE');
  partialFiles = [{ path: '/tmp/partial' }];
  const mapped = await new Promise(resolve => up.parseUpload({ headers: {} }, {}, resolve));
  assert.equal(mapped.code, 'FILE_TOO_LARGE');
  assert.deepEqual(unlinks, ['/tmp/partial'], '解析失败清理临时区残留');
});

test('C-13 附件服务：category/归属一致性、补偿无孤儿、下载 404 语义、软删与联动', async () => {
  const { db } = contractDB();
  const svc = await load('src/services/contractAttachmentService.js', db);
  // category 与记录归属一致性
  assert.deepEqual(await svc.resolveUploadContext(1, { category: 'contract_file' }),
    { category: 'contract_file', invoiceId: null, paymentId: null });
  await assert.rejects(svc.resolveUploadContext(1, { category: 'contract_file', invoiceId: 7 }), { code: 'INVALID_ATTACHMENT' });
  await assert.rejects(svc.resolveUploadContext(1, { category: 'unknown' }), { code: 'INVALID_ATTACHMENT' });
  await assert.rejects(svc.resolveUploadContext(1, { category: 'invoice_pdf' }), { code: 'INVALID_ATTACHMENT' });
  await assert.rejects(svc.resolveUploadContext(1, { category: 'invoice_pdf', invoiceId: 7, paymentId: 9 }), { code: 'INVALID_ATTACHMENT' });
  await assert.rejects(svc.resolveUploadContext(1, { category: 'invoice_pdf', invoiceId: 999 }), { code: 'INVALID_ATTACHMENT' });
  assert.deepEqual(await svc.resolveUploadContext(1, { category: 'invoice_pdf', invoiceId: 7 }),
    { category: 'invoice_pdf', invoiceId: 7, paymentId: null });
  await assert.rejects(svc.resolveUploadContext(1, { category: 'payment_voucher', paymentId: 7 }), { code: 'INVALID_ATTACHMENT' });
  assert.equal((await svc.resolveUploadContext(1, { category: 'payment_voucher', paymentId: 9 })).paymentId, 9);
  await assert.rejects(svc.resolveUploadContext(999, { category: 'contract_file' }), { code: 'NOT_FOUND' });

  // 上传校验（含补偿清理，不写真实文件）
  const f = (name, mime, size, path) => ({ path, filename: 'tmpname', originalname: name, mimetype: mime, size });
  await assert.rejects(svc.uploadMany(1, [], { category: 'contract_file' }, 4), { code: 'INVALID_ATTACHMENT' });
  await assert.rejects(svc.uploadMany(1, [f('a.pdf', 'application/pdf', 0, '/tmp/no-such')], { category: 'contract_file' }, 4),
    { code: 'INVALID_ATTACHMENT' }, '空文件');
  await assert.rejects(svc.uploadMany(1, [f('a.exe', 'application/octet-stream', 10, '/tmp/no-such')], { category: 'contract_file' }, 4),
    { code: 'INVALID_ATTACHMENT' }, '黑名单');
  await assert.rejects(svc.uploadMany(1, [f('a.pdf', 'application/pdf', 21 * 1024 * 1024, '/tmp/no-such')], { category: 'contract_file' }, 4),
    { code: 'FILE_TOO_LARGE' });
  await assert.rejects(svc.uploadMany(1, Array.from({ length: 21 }, () => f('a.pdf', 'application/pdf', 10, '/tmp/no-such')),
    { category: 'contract_file' }, 4), { code: 'PAYLOAD_TOO_LARGE' });
  await assert.rejects(svc.uploadMany(1, [f('a.pdf', 'application/pdf', 10, '/tmp/no-such')],
    { category: 'invoice_pdf', invoiceId: 7 }, 4, { finance: 0 }), { code: 'FORBIDDEN' }, 'body category 二次复核 FINANCE');
  const src = await read('src/services/contractAttachmentService.js');
  assert.match(src, /await cleanup\(placed, list\)/, '补偿清理');
  assert.match(src, /db\.transaction/, '事务只包 DB');
  assert.match(src, /absFromRelPath/, '路径服务端复核');

  // 下载四重校验：跨合同 / 软删 / 路径非法 / 文件缺失一律 NOT_FOUND
  db.state.attachments.push({
    id: 21, contract_id: 1, category: 'contract_file', invoice_id: null, payment_id: null,
    original_name: '合同 "A".pdf', stored_name: 'a'.repeat(48), rel_path: 'bogus',
    mime: 'application/pdf', size_bytes: 10, sha256: '0'.repeat(64), uploaded_by: 4,
    uploaded_at: '2026-01-01 09:00', deleted_at: null,
  });
  await assert.rejects(svc.downloadAttachment(2, 21), { code: 'NOT_FOUND' }, '跨合同');
  await assert.rejects(svc.downloadAttachment(1, 999), { code: 'NOT_FOUND' });
  await assert.rejects(svc.downloadAttachment(1, 21), { code: 'NOT_FOUND' }, 'rel_path 非法或文件缺失');
  db.state.attachments[0].deleted_at = '2026-01-02 09:00';
  await assert.rejects(svc.downloadAttachment(1, 21), { code: 'NOT_FOUND' }, '软删不可下载');
  assert.equal((await svc.listAttachments(1)).length, 0, '列表排除软删行');
  db.state.attachments[0].deleted_at = null;
  assert.equal((await svc.listAttachments(1, 'contract_file')).length, 1);
  await assert.rejects(svc.listAttachments(1, 'bad'), { code: 'VALIDATION_ERROR' });
  // 软删除 + 日志
  assert.deepEqual(await svc.softDelete(1, 21, 4), { ok: true });
  assert.ok(db.state.attachments[0].deleted_at);
  assert.ok(db.state.logs.some(l => l.action === 'attachment.delete'));
  await assert.rejects(svc.softDelete(1, 21, 4), { code: 'NOT_FOUND' });
  // 记录删除联动软删
  db.state.attachments.push({
    ...db.state.attachments[0], id: 22, category: 'invoice_pdf', invoice_id: 7,
    payment_id: null, deleted_at: null, rel_path: 'contracts/1/' + 'b'.repeat(48),
  });
  const n = await svc.softDeleteByRef(1, 'invoice_pdf', 'invoiceId', 7, '2026-01-03 09:00', 4);
  assert.equal(n, 1);
  assert.ok(db.state.attachments.find(a => a.id === 22).deleted_at);
  assert.ok(db.state.logs.some(l => l.action === 'attachment.linked_delete'));
  await assert.rejects(svc.softDeleteByRef(1, 'invoice_pdf', 'bad', 7, 'x', 4), { code: 'VALIDATION_ERROR' });
});

/* ---------------- 批次 B：T04 记录链路 ---------------- */
test('C-14 记录服务：日期/金额/方向/单位/记账标记、CAS、排序、删除联动软删留痕', async () => {
  const { db } = contractDB();
  const svc = await load('src/services/contractRecordService.js', db);
  // 归一化
  assert.deepEqual(svc.normalizeInvoice({ invoiceDate: '2026-01-10', amount: '100.50', remark: '' }),
    { invoiceDate: '2026-01-10', amount: '100.50', remark: null });
  assert.throws(() => svc.normalizeInvoice({ invoiceDate: '2099-01-01', amount: '1' }), { code: 'FUTURE_DATE' });
  assert.throws(() => svc.normalizeInvoice({ invoiceDate: '2026-02-30', amount: '1' }), { code: 'VALIDATION_ERROR' });
  assert.throws(() => svc.normalizeInvoice({ invoiceDate: '2026-01-01', amount: '1e3' }), { code: 'VALIDATION_ERROR' });
  const p = svc.normalizePayment({ docNo: '', amount: '20', payeeParty: '', direction: '',
    paymentDate: '2026-01-11', handedToFinance: false, remark: '' });
  assert.equal(p.direction, null, '方向可空');
  assert.equal(p.docNo, '', '公文编号手填、不自动带出');
  assert.equal(p.payeeParty, '', '单位不预填');
  assert.equal(p.handedToFinance, 0);
  assert.equal(svc.normalizePayment({ ...p, direction: '收款', handedToFinance: 1 }).direction, '收款');
  assert.throws(() => svc.normalizePayment({ ...p, direction: '其他' }), { code: 'VALIDATION_ERROR' });
  assert.throws(() => svc.normalizePayment({ ...p, handedToFinance: 'yes' }), { code: 'VALIDATION_ERROR' });
  assert.throws(() => svc.normalizePayment({ ...p, paymentDate: '2099-01-01' }), { code: 'FUTURE_DATE' });
  // 列表与排序
  assert.equal((await svc.listInvoices(1))[0].invoiceDate, '2026-01-10');
  assert.equal((await svc.listPayments(1))[0].paymentDate, '2026-01-11');
  assert.equal((await svc.listPayments(1, { direction: '收款' })).length, 0);
  await assert.rejects(svc.listPayments(1, { direction: 'bad' }), { code: 'VALIDATION_ERROR' });
  await assert.rejects(svc.listInvoices(999), { code: 'NOT_FOUND' });
  // 新建
  const inv = await svc.createRecord('invoice', 1, { invoiceDate: '2026-02-01', amount: '300', remark: 'x' }, 4);
  assert.equal(inv.version, 1);
  assert.ok(db.state.logs.some(l => l.action === 'invoice.create'));
  const pay = await svc.createRecord('payment', 1,
    { docNo: 'GW-9', amount: '400', payeeParty: '甲方单位', direction: '付款',
      paymentDate: '2026-02-02', handedToFinance: true, remark: '' }, 4);
  assert.equal(pay.version, 1);
  const created = db.state.payments.find(r => r.id === pay.id);
  assert.equal(created.handed_to_finance, 1);
  assert.equal(created.finance_handed_by, 4);
  assert.ok(created.finance_handed_at, '记账标记写操作人/时间');
  assert.ok(db.state.logs.some(l => l.action === 'payment.finance_flag'));
  assert.ok(db.state.logs.some(l => l.action === 'payment.create'));
  // CAS 与记账标记改回
  await assert.rejects(svc.updateRecord('invoice', 1, 999, { expectedVersion: 1 }, 4), { code: 'NOT_FOUND' });
  await assert.rejects(svc.updateRecord('invoice', 1, 7, { expectedVersion: undefined, invoiceDate: '2026-01-10', amount: '1' }, 4),
    { code: 'VALIDATION_ERROR' });
  db.state.updateChanges = 0;
  await assert.rejects(svc.updateRecord('invoice', 1, 7,
    { expectedVersion: 1, invoiceDate: '2026-01-10', amount: '1' }, 4), { code: 'STATE_CONFLICT' });
  db.state.updateChanges = 1;
  assert.deepEqual(await svc.updateRecord('invoice', 1, 7,
    { expectedVersion: 1, invoiceDate: '2026-01-10', amount: '150' }, 4),
    { ok: true, version: 2, financeFlagChanged: false });
  assert.ok(db.state.logs.some(l => l.action === 'invoice.update'));
  const back = await svc.updateRecord('payment', 1, pay.id,
    { expectedVersion: 1, docNo: 'GW-9', amount: '400', payeeParty: '甲方单位', direction: null,
      paymentDate: '2026-02-02', handedToFinance: false, remark: '' }, 4);
  assert.equal(back.financeFlagChanged, true, '允许改回且留痕');
  const flags = db.state.logs.filter(l => l.action === 'payment.finance_flag');
  assert.equal(flags.length, 2);
  assert.deepEqual(JSON.parse(flags.pop().detail).after, 0);
  // 删除联动软删 + 同事务日志
  db.state.attachments.push({
    id: 31, contract_id: 1, category: 'invoice_pdf', invoice_id: 7, payment_id: null,
    original_name: 'a.pdf', stored_name: 'c'.repeat(48), rel_path: 'contracts/1/' + 'c'.repeat(48),
    mime: 'application/pdf', size_bytes: 10, sha256: '0'.repeat(64), uploaded_by: 4,
    uploaded_at: '2026-01-01 09:00', deleted_at: null,
  });
  const del = await svc.deleteRecord('invoice', 1, 7, 4);
  assert.equal(del.softDeletedAttachments, 1);
  assert.ok(db.state.attachments.find(a => a.id === 31).deleted_at, 'Q-02 悬挂引用保留、附件软删');
  assert.equal(db.state.invoices.some(r => r.id === 7), false);
  assert.ok(db.state.logs.some(l => l.action === 'invoice.delete'));
  assert.ok(db.state.logs.some(l => l.action === 'attachment.linked_delete'));
  await assert.rejects(svc.deleteRecord('payment', 1, 999, 4), { code: 'NOT_FOUND' });
  const payDel = await svc.deleteRecord('payment', 1, 9, 4);
  assert.equal(payDel.softDeletedAttachments, 0);
  assert.ok(db.state.logs.some(l => l.action === 'payment.delete'));
});

test('C-15 api.js 零回归：request/4 方法/401 拦截不变，新增 upload/download helper', async () => {
  const code = await read('public/js/api.js');
  assert.match(code, /^const request = \(method, path, body\) => fetch\(path, \{/m);
  assert.match(code, /if \(res\.status === 401\) \{\s*_onSessionExpired\(\);/);
  for (const line of ["  get: p => request('GET', p),", "  post: (p, b) => request('POST', p, b || {}),",
    "  put: (p, b) => request('PUT', p, b || {}),", "  del: p => request('DELETE', p),"]) {
    assert.ok(code.includes(line), '既有方法被改: ' + line);
  }
  assert.match(code, /upload: \(p, formData, opts = \{\}\)/);
  assert.match(code, /uploadUrl: \(p, formData, opts = \{\}\)/);
  assert.match(code, /download: async \(p, opts = \{\}\)/);
  assert.match(code, /downloadUrl: \(p, opts = \{\}\)/);
  assert.ok(!/multipartRequest[\s\S]{0,260}Content-Type/.test(code), 'FormData 不设 Content-Type');

  const calls = [];
  const ctx = vm.createContext({
    fetch: (u, init) => { calls.push({ u, init }); return Promise.resolve({
      status: 200, ok: true, json: async () => ({ ok: 1 }), blob: async () => ({ size: 3 }),
    }); },
    window: { location: { href: 'http://localhost:3456/' } },
    URL, console, setTimeout: () => {}, document: { createElement: () => ({}), body: { appendChild: () => {} } },
  });
  new vm.Script(code + '\n;globalThis.__api = api;').runInContext(ctx);
  const api = ctx.__api;
  assert.equal(api.uploadUrl('/api/contracts/1/attachments', { get: () => 'invoice_pdf' }),
    '/api/contracts/1/attachments?category=invoice_pdf', 'category 同步 query 供权限先行');
  assert.equal(api.downloadUrl('/api/contracts/1/attachments/2?a=1', { download: true }),
    '/api/contracts/1/attachments/2?a=1&download=1');
  const fd = { get: () => 'contract_file' };
  assert.deepEqual(await api.upload('/api/contracts/1/attachments', fd), { ok: 1 });
  assert.equal(calls[0].u, '/api/contracts/1/attachments?category=contract_file');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.equal(calls[0].init.body, fd);
  assert.equal(calls[0].init.headers, undefined, 'boundary 由浏览器生成');
  assert.deepEqual(await api.get('/x'), { ok: 1 });
  assert.equal((await api.download('/api/contracts/1/attachments/2')).size, 3);
  assert.equal(calls.at(-1).init.credentials, 'same-origin');
});

test('C-16 全局一致性：路由顺序、权限链、ERR 三码、动作字典、补偿与零回归边界', async () => {
  const routes = await read('src/routes/contracts.js');
  assert.ok(routes.indexOf("router.post('/:id/attachments', requireUploadPerm, parseUpload")
    > routes.indexOf("router.delete('/:id'"), '批次 B 路由追加在批次 A 之后');
  assert.ok(routes.indexOf("router.get('/export'") < routes.indexOf("router.get('/:id'"));
  assert.match(routes, /router\.get\('\/:id\/attachments', requireContractPerm\('VIEW'\)/);
  assert.match(routes, /router\.get\('\/:id\/attachments\/:aid', requireContractPerm\('VIEW'\)/);
  assert.match(routes, /router\.delete\('\/:id\/attachments\/:aid', requireContractPerm\('UPLOAD'\)/);
  assert.match(routes, /router\.post\('\/:id\/invoices', requireContractPerm\('FINANCE'\)/);
  assert.match(routes, /router\.post\('\/:id\/payments', requireContractPerm\('FINANCE'\)/);
  assert.match(routes, /'X-Content-Type-Options': 'nosniff'/);
  assert.equal((routes.match(/wrap\(async/g) || []).length, 23, '所有 async handler 均 wrap');
  const http = await read('src/utils/http.js');
  for (const c of ['DUPLICATE_CONTRACT_NO', 'INVALID_ATTACHMENT', 'FILE_TOO_LARGE']) {
    assert.match(http, new RegExp(c + ': \\{ status:'));
  }
  const audit = await read('src/services/contractAuditService.js');
  for (const a of ['attachment.upload', 'attachment.delete', 'attachment.linked_delete',
    'invoice.create', 'payment.finance_flag', 'permission.grant']) {
    assert.ok(audit.includes("'" + a + "'"), '动作字典缺 ' + a);
  }
  const upload = await read('src/middleware/upload.js');
  assert.match(upload, /requireContractPerm\('UPLOAD'\)/);
  assert.match(upload, /limits: \{[\s\S]*fileSize: MAX_FILE_BYTES[\s\S]*files: MAX_FILES/);
  const attach = await read('src/services/contractAttachmentService.js');
  assert.match(attach, /IO/); // 注释明确文件 IO 在事务外
  assert.match(attach, /cleanup\(placed, list\)/);
  const record = await read('src/services/contractRecordService.js');
  assert.match(record, /softDeleteByRef/);
  assert.match(record, /version = version \+ 1/);
  // T05 收尾：脚本顺序、新视图与前端增量已就位
  const html = await read('public/index.html');
  assert.match(html, /views-admin\.js/);
  assert.ok(html.indexOf('/js/api.js') < html.indexOf('/js/views-contract.js'));
  assert.ok(html.indexOf('/js/views-contract.js') < html.indexOf('/js/app.js'));
  assert.match(await read('public/js/app.js'), /NAV/);
  assert.match(await read('public/js/views-contract.js'), /async function renderContract/);
  assert.ok((await read('public/css/style.css')).length > 0);
  assert.match(await read('scripts/deploy/release-contract.sh'), /--exclude data\//);
});

test('C-17 上传成功入库与「入库失败无孤儿」补偿（文件 IO 在事务外）', async () => {
  const { db, setFailInsert } = contractDB();
  const calls = { mkdir: [], rename: [], unlink: [], stat: [] };
  const fpStub = new vm.SyntheticModule(['mkdir', 'rename', 'stat', 'unlink'], function () {
    this.setExport('mkdir', async (...a) => { calls.mkdir.push(a); });
    this.setExport('rename', async (...a) => { calls.rename.push(a); });
    this.setExport('stat', async (...a) => { calls.stat.push(a); return { size: 10 }; });
    this.setExport('unlink', async (...a) => { calls.unlink.push(a); });
  });
  const fsStub = new vm.SyntheticModule(['createReadStream'], function () {
    this.setExport('createReadStream', () => {
      const h = {};
      const stream = { on: (ev, fn) => { h[ev] = fn; return stream; } };
      queueMicrotask(() => { if (h.data) h.data(Buffer.from('abc')); if (h.end) h.end(); });
      return stream;
    });
  });
  const svc = await load('src/services/contractAttachmentService.js', db, s => {
    if (s === 'node:fs/promises') return fpStub;
    if (s === 'node:fs') return fsStub;
    return undefined;
  });
  const file = () => ({ path: '/tmp/contract-upload-x', filename: 'tmpname',
    originalname: '合同 "A".pdf', mimetype: 'application/pdf', size: 10 });
  const ok = await svc.uploadMany(1, [file()], { category: 'contract_file' }, 4, { finance: 0 });
  assert.equal(ok.length, 1);
  assert.match(ok[0].relPath, /^contracts\/1\/[a-f0-9]{48}$/);
  assert.match(ok[0].sha256, /^[a-f0-9]{64}$/);
  assert.equal(ok[0].originalName.includes('"'), false, '原始名不进路径');
  assert.equal(calls.rename.length, 1);
  assert.equal(calls.unlink.length, 0);
  assert.equal(db.state.attachments.length, 1);
  assert.ok(db.state.logs.some(l => l.action === 'attachment.upload'));
  const d = await svc.downloadAttachment(1, ok[0].id, false);
  assert.equal(d.inline, true);
  assert.match(d.contentDisposition, /filename\*=UTF-8''/);
  assert.ok(calls.stat.length >= 1);
  // 入库失败 → 补偿删除已归位文件与临时区残留，DB 无孤儿行
  calls.unlink.length = 0;
  setFailInsert(true);
  await assert.rejects(svc.uploadMany(1, [file()], { category: 'contract_file' }, 4, { finance: 0 }),
    /DB down/);
  assert.ok(calls.unlink.some(a => a[0] === '/tmp/contract-upload-x'), '临时区残留被清理');
  assert.ok(calls.unlink.some(a => a[0].includes('/contracts/1/')), '已归位文件被删除');
  assert.equal(db.state.attachments.length, 1, '事务回滚后无孤儿元数据');
});

/* ---------------- 批次 C：T05 前端集成与收尾 ---------------- */
test('C-18 T05 静态一致性：脚本顺序、权限显隐、admin 第 5 tab、样式/冒烟/日志', async () => {
  const html = await read('public/index.html');
  const seq = [...html.matchAll(/<script src="\/js\/([^"]+)"/g)].map(m => m[1]);
  assert.ok(seq.indexOf('api.js') < seq.indexOf('views-contract.js'));
  assert.equal(seq.at(-1), 'app.js', 'app.js 必须最后');
  assert.equal(seq.filter(x => x === 'views-contract.js').length, 1);
  assert.ok(html.indexOf('/vendor/xlsx.full.min.js') < html.indexOf('/js/app.js'));

  const app = await read('public/js/app.js');
  assert.match(app, /\{ view:'contract',\s+label:'合同管理', roles:\['admin', 'pm', 'dev'\], perm:'VIEW' \}/);
  assert.match(app, /n\.roles\.includes\(me\.role\)\s*&& \(!n\.perm \|\| !!\(state\.contractPerm && state\.contractPerm\.view\)\)/);
  assert.match(app, /case 'contract':\s+await renderContract\(main\)/);
  assert.match(app, /api\.get\('\/api\/contracts\/permissions\/me'\)/);
  assert.match(app, /loadContractPerm\(\)/);
  assert.equal((app.match(/state\.contractPerm = null;/g) || []).length, 3, '初始化 / 会话失效 / 登出均清空');
  assert.ok(app.indexOf('loadContractPerm(); // 每小时') > 0, '每小时刷新 today 时同步刷新权限位');
  assert.ok(app.indexOf('renderView()') > 0);

  const admin = await read('public/js/views-admin.js');
  assert.match(admin, /let baseTab = 'dept';\s*\/\/ dept \| project \| user \| system \| contractPerm/);
  assert.match(admin, /\{ k:'contractPerm', label:'合同权限' \}/);
  assert.match(admin, /else if \(baseTab === 'contractPerm'\) await renderContractPermTab\(body\);/);
  assert.match(admin, /async function renderContractPermTab\(body\)/);
  assert.match(admin, /api\.get\('\/api\/contracts\/permissions'\)/);
  assert.match(admin, /api\.put\(`\/api\/contracts\/permissions\/\$\{uid\}`/);
  assert.match(admin, /admin 隐式全权/);
  for (const s of ["{ k:'dept',   label:'部门管理' }", "{ k:'project', label:'项目管理' }",
    "{ k:'user',   label:'人员管理' }", "{ k:'system', label:'系统设置' }",
    'async function renderSystemTab(body)', 'function exportStats(sd, days, ym, workTypeLabel)']) {
    assert.ok(admin.includes(s), '原有 4 tab 逻辑被改: ' + s);
  }

  const css = await read('public/css/style.css');
  for (const c of ['.pager{', '.summary-cards{', '.att-group{', '.perm-table input', '.upload-tip{', '.ct-hint{']) {
    assert.ok(css.includes(c), '样式缺失: ' + c);
  }
  assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length, 'CSS 大括号配平');
  const smoke = await read('scripts/smoke.sh');
  for (const s of ['合同附件未登录下载 401', '合同列表分页 200', '合同权限位读取 200',
    '无 EDIT 权限新建合同 403', '无 VIEW 权限读合同列表 403']) {
    assert.ok(smoke.includes(s), '冒烟缺: ' + s);
  }
  assert.match(await read('CHANGELOG.md'), /## \[2\.1\.0\]/);
  // api.js 与后端文件零回归边界（批次 C 只做前端集成）
  const api = await read('public/js/api.js');
  assert.match(api, /^const request = \(method, path, body\) => fetch\(path, \{/m);
  assert.match(api, /upload: \(p, formData, opts = \{\}\)/);
});

test('C-19 合同视图行为：筛选小驼峰、空串空值、日期/金额校验、导出行数与降级', async () => {
  const toasts = [];
  const CtxURL = class extends URL {};
  CtxURL.createObjectURL = () => 'blob:fake';
  CtxURL.revokeObjectURL = () => {};
  const fakeEl = () => ({
    className: '', textContent: '', href: '', download: '', style: {},
    appendChild() {}, click() {}, remove() {},
  });
  const ctx = vm.createContext({
    console, URL: CtxURL, URLSearchParams, Blob: class {}, FormData: class {},
    setTimeout: () => {}, __toasts: toasts,
    fetch: () => Promise.resolve({ status: 200, ok: true, json: async () => ({}), blob: async () => ({}) }),
    window: { location: { href: 'http://localhost:3456/' }, open: () => {} },
    document: {
      querySelector: s => s === '#toast-root' ? fakeEl() : null,
      querySelectorAll: () => [],
      createElement: () => fakeEl(),
      body: { appendChild: () => {} },
    },
  });
  for (const f of ['public/js/util.js', 'public/js/ui.js', 'public/js/api.js', 'public/js/views-contract.js']) {
    new vm.Script(await read(f), { filename: f }).runInContext(ctx);
  }
  vm.runInContext("state.today = '2026-12-16'; state.contractPerm = {view:1,edit:1,upload:1,finance:1}; toast = (m) => __toasts.push(m);", ctx);
  const run = expr => vm.runInContext(expr, ctx);
  assert.equal(run('CT_FILTER_KEYS.join(",")'),
    'name,contractNo,docNo,partyA,partyB,signDateFrom,signDateTo,amountMin,amountMax');
  assert.equal(run("ctVal(null)"), '');
  assert.equal(run("ctVal(undefined)"), '');
  assert.equal(run("ctDash('')"), '<span class="muted">—</span>');
  assert.equal(run("ctDash('')").includes('undefined'), false, "'' 不得显示 undefined");
  assert.equal(run("ctValidDate('2026-02-30')"), false);
  assert.equal(run("ctValidDate('2026-02-28')"), true);
  assert.equal(run("ctValidAmount('1e3')"), false);
  assert.equal(run("ctValidAmount('0')"), false);
  assert.equal(run("ctValidAmount('1.234')"), false);
  assert.equal(run("ctValidAmount('1000.50')"), true);
  assert.equal(run("ctIsPdf('a.PDF','application/octet-stream')"), true);
  assert.equal(run("ctIsPdf('a.png','application/pdf')"), true);
  assert.equal(run('ctPerm("finance")'), true);
  // 筛选参数：仅白名单小驼峰键，分页参数只在 withPaging 时出现
  run("contractState.filters.name = 'A&B'; contractState.filters.amountMin = '10'; contractState.page = 3; contractState.pageSize = 50;");
  const q = run('ctQs(false)');
  assert.equal(q, '?name=A%26B&amountMin=10');
  assert.ok(q.includes('contractNo') === false && q.includes('page') === false);
  assert.equal(run('ctQs(true)'), '?name=A%26B&amountMin=10&page=3&pageSize=50');
  // 导出：SheetJS 可用 / 不可用降级 / 行数不一致 / 大数据量提示
  vm.runInContext('__XLSX = {utils:{aoa_to_sheet:()=>({}),book_new:()=>({}),book_append_sheet:()=>{}},writeFile:()=>{}}; XLSX = __XLSX;', ctx);
  run("exportContractLedger({items:[{name:'合同A',amount:100,invoicedTotal:20,paidTotal:30,attachmentCount:1}],total:1})");
  assert.ok(toasts.some(t => t.includes('导出成功') && t.includes('1 行')));
  toasts.length = 0;
  run('XLSX = undefined;');
  run("exportContractLedger({items:[{name:'合同A',amount:100}],total:2})");
  assert.ok(toasts.some(t => t.includes('不一致')), 'items.length 应等于 total');
  assert.ok(toasts.some(t => t.includes('降级导出 CSV')));
  toasts.length = 0;
  run("exportContractLedger({items:Array.from({length:5001},(_,i)=>({name:'C'+i,amount:1})),total:5001})");
  assert.ok(toasts.some(t => t.includes('数据量较大')), 'Q-04 >5000 行性能提示');
});

/* ================= QA 独立验证轮次：工程师用例之外的边界与错误路径 ================= */

/** 设计 §4.1~4.4 的 23 条路由 → 所需权限码（ADMIN 表示 requireRole('admin')）。 */
const QA_ROUTE_MATRIX = Object.freeze([
  ['get', '/permissions/me', ['LOGIN']],
  ['get', '/permissions', ['ADMIN']],
  ['put', '/permissions/:userId', ['ADMIN']],
  ['get', '/export', ['VIEW']],
  ['get', '/', ['VIEW']],
  ['post', '/', ['EDIT']],
  ['get', '/:id/summary', ['VIEW']],
  ['get', '/:id/audit-log', ['VIEW']],
  ['get', '/:id', ['VIEW']],
  ['put', '/:id', ['EDIT']],
  ['delete', '/:id', ['EDIT']],
  ['get', '/:id/attachments', ['VIEW']],
  ['post', '/:id/attachments', ['UPLOAD']],
  ['get', '/:id/attachments/:aid', ['VIEW']],
  ['delete', '/:id/attachments/:aid', ['UPLOAD']],
  ['get', '/:id/invoices', ['VIEW']],
  ['post', '/:id/invoices', ['FINANCE']],
  ['put', '/:id/invoices/:iid', ['FINANCE']],
  ['delete', '/:id/invoices/:iid', ['FINANCE']],
  ['get', '/:id/payments', ['VIEW']],
  ['post', '/:id/payments', ['FINANCE']],
  ['put', '/:id/payments/:pid', ['FINANCE']],
  ['delete', '/:id/payments/:pid', ['FINANCE']],
]);

/** 按设计装配路由（express / multer 用桩），返回注册表与内存库。 */
async function qaLoadRoutes(db) {
  const registered = [];
  const Router = () => {
    const push = method => (path, ...handlers) => registered.push({ method, path, handlers });
    return { use: push('use'), get: push('get'), post: push('post'), put: push('put'), delete: push('delete') };
  };
  const expressStub = new vm.SyntheticModule(['Router'], function () { this.setExport('Router', Router); });
  const multerStub = new vm.SyntheticModule(['default'], function () {
    const m = () => ({ array: () => (_req, _res, next) => next() });
    m.diskStorage = () => ({});
    m.MulterError = class MulterError extends Error {};
    this.setExport('default', m);
  });
  await load('src/routes/contracts.js', db, s => {
    if (s === 'express') return expressStub;
    if (s === 'multer') return multerStub;
    return undefined;
  });
  return registered;
}

test('QA-C20 全路由权限矩阵：隐含 VIEW、零缓存授权升降级、admin 隐式全权且仅 admin 可授权', async () => {
  const db = memoryDB();
  const registered = await qaLoadRoutes(db);
  const find = (method, path) => registered.find(r => r.method === method && r.path === path);
  assert.equal(registered.filter(r => r.method !== 'use').length, 23, '§4 共 23 条路由');
  for (const [method, path] of QA_ROUTE_MATRIX) assert.ok(find(method, path), `缺路由 ${method} ${path}`);
  const devReq = () => ({ user: { id: 4, role: 'dev' }, query: {}, body: {}, params: {} });

  const scenarios = [
    { name: 'ZERO', bits: BITS(), perms: { view: 0, edit: 0, upload: 0, finance: 0 } },
    { name: 'VIEW', bits: BITS({ canView: 1 }), perms: { view: 1, edit: 0, upload: 0, finance: 0 } },
    { name: 'EDIT', bits: BITS({ canEdit: 1 }), perms: { view: 1, edit: 1, upload: 0, finance: 0 } },
    { name: 'UPLOAD', bits: BITS({ canUpload: 1 }), perms: { view: 1, edit: 0, upload: 1, finance: 0 } },
    { name: 'FINANCE', bits: BITS({ canFinance: 1 }), perms: { view: 1, edit: 0, upload: 0, finance: 1 } },
  ];
  for (const sc of scenarios) {
    db.state.permissions.set(4, RAW(sc.bits));
    for (const [method, path, wanted] of QA_ROUTE_MATRIX) {
      if (wanted[0] === 'LOGIN') continue;
      const out = await callMw(find(method, path).handlers[0], devReq());
      const allow = wanted[0] !== 'ADMIN' && wanted.every(c => sc.perms[c.toLowerCase()]);
      if (allow) assert.equal(out.next, true, `${sc.name} 应放行 ${method} ${path}`);
      else assert.equal(out.error && out.error.code, 'FORBIDDEN', `${sc.name} 应 403 ${method} ${path}`);
    }
  }
  // admin 隐式全权：权限表无该账号行，仍通过全部 22 条带权限链的路由
  db.state.permissions.delete(4);
  for (const [method, path, wanted] of QA_ROUTE_MATRIX) {
    if (wanted[0] === 'LOGIN') continue;
    const out = await callMw(find(method, path).handlers[0],
      { user: { id: 1, role: 'admin' }, query: {}, body: {}, params: {} });
    assert.equal(out.next, true, `admin 应放行 ${method} ${path}`);
  }
  // 授权实时生效：升权 / 降权在下一次请求即生效；每次请求都读表（无跨请求缓存）
  const before = db.queryLog.length;
  db.state.permissions.set(4, RAW(BITS()));
  assert.equal((await callMw(find('post', '/').handlers[0], devReq())).error.code, 'FORBIDDEN');
  db.state.permissions.set(4, RAW(BITS({ canEdit: 1 })));
  assert.equal((await callMw(find('post', '/').handlers[0], devReq())).next, true);
  db.state.permissions.set(4, RAW(BITS()));
  assert.equal((await callMw(find('post', '/').handlers[0], devReq())).error.code, 'FORBIDDEN');
  assert.equal(db.queryLog.length - before, 3, '三次请求三次读表，零缓存');
  // 未登录 / 首次改密边界
  assert.equal((await callMw(find('get', '/').handlers[0], { user: null, query: {} })).error.code, 'UNAUTHORIZED');
  assert.equal((await callMw(find('get', '/').handlers[0],
    { user: { id: 4, role: 'dev', mustChangePassword: true }, query: {} })).error.code, 'FORBIDDEN');
  // 发票/凭证上传：query.category 决定 FINANCE 前置判定
  db.state.permissions.set(4, RAW(BITS({ canUpload: 1 })));
  const upMw = find('post', '/:id/attachments').handlers[0];
  assert.equal((await callMw(upMw, { ...devReq(), query: { category: 'invoice_pdf' } })).error.code, 'FORBIDDEN');
  db.state.permissions.set(4, RAW(BITS({ canUpload: 1, canFinance: 1 })));
  assert.equal((await callMw(upMw, { ...devReq(), query: { category: 'payment_voucher' } })).next, true);
  assert.equal((await callMw(upMw, { ...devReq(), query: { category: 'contract_file' } })).next, true);
  // 未注册权限码 fail-fast（防路由误拼写导致静默放行）
  const { requireContractPerm } = await load('src/middleware/contractPerm.js', db);
  assert.throws(() => requireContractPerm('SUPER'), /未注册权限码/);
});

test('QA-C21 白名单/分页边界/跨页稳定排序：列表与导出共用同一 WHERE 与 ORDER BY', async () => {
  const db = memoryDB();
  const svc = await load('src/services/contractService.js', db);
  const audit = await load('src/services/contractAuditService.js', db);
  assert.deepEqual(svc.FILTER_KEYS, ['name', 'contractNo', 'docNo', 'partyA', 'partyB',
    'signDateFrom', 'signDateTo', 'amountMin', 'amountMax']);
  assert.ok(Object.isFrozen(svc.FILTER_KEYS), '白名单不可变');
  const junk = Object.fromEntries(['page', 'pageSize', 'evil', 'c.name', 'constructor',
    'toString', 'signDateFromX', 'amountMinX', '__proto__'].map(k => [k, 'x; DROP TABLE contracts']));
  const blank = svc.buildContractFilter(junk);
  assert.equal(blank.where, '', '未知键（含分页键）一律忽略');
  assert.deepEqual(blank.params, []);
  // LIKE 转义含反斜杠本身
  const raw = ['a', '\\', '%', '_'].join('');
  const escaped = svc.buildContractFilter({ name: ' ' + raw + ' ' });
  assert.equal(escaped.params[0], '%' + ['a', '\\\\', '\\%', '\\_'].join('') + '%');
  for (const bad of [{ signDateFrom: '2026-02-30' }, { signDateTo: '2026-13-01' },
    { amountMin: '1.234' }, { amountMax: '-1' }, { amountMin: '1000000000000.00' }]) {
    assert.throws(() => svc.buildContractFilter(bad), { code: 'VALIDATION_ERROR' }, JSON.stringify(bad));
  }
  assert.deepEqual(svc.buildContractFilter({ amountMin: '0', amountMax: '999999999999.99' }).params,
    ['0', '999999999999.99'], '非负边界允许');
  // 分页非法值在列表与日志中一致为 400
  for (const bad of [{ page: '0' }, { page: '-1' }, { page: '1.5' }, { page: 'abc' },
    { page: Infinity }, { page: [] }, { pageSize: 0 }, { pageSize: 'x' },
    { pageSize: 1.5 }, { pageSize: NaN }, { pageSize: 101 }]) {
    await assert.rejects(svc.listPaged(bad), { code: 'VALIDATION_ERROR' });
    assert.throws(() => audit.parsePaging(bad), { code: 'VALIDATION_ERROR' });
  }
  assert.deepEqual(audit.parsePaging({}, { defaultPageSize: 5, maxPageSize: 10 }), { page: 1, pageSize: 5 });
  assert.throws(() => audit.parsePaging({ pageSize: 11 }, { maxPageSize: 10 }), { code: 'VALIDATION_ERROR' });

  const q = { page: 3, pageSize: 100, name: 'A', signDateFrom: '2026-01-01', amountMax: '999.99' };
  db.state.countTotal = 250;
  db.state.selectItems = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const list = await svc.listPaged(q);
  assert.equal(list.total, 250, 'total 为筛选全量而非当页');
  const countSql = db.queryLog.filter(x => x.sql.startsWith('SELECT COUNT(*) AS total FROM contracts c')).pop();
  const listSql = db.queryLog.filter(x => x.sql.startsWith('SELECT c.id, c.name')).pop();
  const where = countSql.sql.slice(countSql.sql.indexOf(' WHERE'));
  assert.equal(where, ' WHERE c.name LIKE ? AND c.sign_date >= ? AND c.amount <= ?');
  assert.ok(listSql.sql.includes(where), 'COUNT 与列表共用同一 WHERE');
  assert.deepEqual(countSql.p, ['%A%', '2026-01-01', '999.99']);
  assert.deepEqual(listSql.p.slice(0, -2), countSql.p, '参数化且顺序一致');
  assert.deepEqual(listSql.p.slice(-2), [100, 200], 'page=3/pageSize=100 → OFFSET 200');
  assert.ok(listSql.sql.endsWith(' ORDER BY c.sign_date DESC, c.id DESC LIMIT ? OFFSET ?'),
    '稳定排序以 id DESC 兜底，跨页不重复不漏');
  assert.equal((listSql.sql.match(/ORDER BY/g) || []).length, 1);

  db.state.countTotal = 3;
  const exp = await svc.exportAll({ ...q, page: 9, pageSize: 1 });
  assert.equal(exp.items.length, 3);
  assert.equal(exp.total, exp.items.length, 'AC-08 items.length === total');
  const expSql = db.queryLog.filter(x => x.sql.startsWith('SELECT c.id, c.name')).pop();
  assert.ok(expSql.sql.includes(where), '导出复用同一筛选构造器');
  assert.ok(!/LIMIT|OFFSET/.test(expSql.sql), '导出不分页');
  assert.ok(expSql.sql.endsWith(' ORDER BY c.sign_date DESC, c.id DESC'));
  assert.deepEqual(expSql.p, countSql.p, '导出与列表参数完全相同（分页键被忽略）');
  assert.ok(exp.generatedAt);
});

test('QA-C22 主数据错误路径：CAS 令牌、空串存 NULL、编号重复、FUTURE_DATE、金额两位与并发唯一键映射', async () => {
  const db = memoryDB();
  const svc = await load('src/services/contractService.js', db);
  const date = await load('src/utils/date.js', {});
  // 金额 / 日期边界
  assert.equal(svc.normalizeAmount('999999999999.99'), '999999999999.99');
  assert.equal(svc.normalizeAmount(' 0.01 '), '0.01');
  assert.equal(svc.normalizeAmount('001.00'), '001.00');
  for (const bad of ['1000000000000.00', '0', '-1', '1.234', '1e3', '.5', '1.', 'abc', '']) {
    assert.throws(() => svc.normalizeAmount(bad), { code: 'VALIDATION_ERROR' }, bad);
  }
  assert.equal(svc.normalizeDate(date.serverToday(), '签订日期'), date.serverToday(), '今天允许');
  assert.throws(() => svc.normalizeDate('2099-01-01', '签订日期'), { code: 'FUTURE_DATE' });
  assert.throws(() => svc.normalizeDate('2026-02-29', '签订日期'), { code: 'VALIDATION_ERROR' });
  const np = svc.normalizePayload({ ...GOOD, contractNo: '  ', docNo: '', remark: '  ' });
  assert.equal(np.contractNo, null, 'K-08 空串编号存 NULL');
  assert.equal(np.docNo, null);
  assert.equal(np.remark, null);
  assert.equal(np.amount, '1000.50');
  // 并发窗口内的 ER_DUP_ENTRY 应映射为业务码，普通错误原样抛出
  let failKind = null;
  const dupErr = () => Object.assign(new Error('Duplicate entry'), {
    code: 'ER_DUP_ENTRY', errno: 1062, sqlMessage: "Duplicate entry 'HT-1' for key 'uk_contract_no'",
  });
  db.addHandler((s) => {
    if (failKind === 'insert' && s.startsWith('INSERT INTO contracts')) throw dupErr();
    if (failKind === 'update' && s.startsWith('UPDATE contracts SET name=?')) throw dupErr();
    if (failKind === 'other' && s.startsWith('UPDATE contracts SET name=?')) throw new Error('plain db error');
    return { handled: false };
  });
  failKind = 'insert';
  await assert.rejects(svc.create({ ...GOOD, contractNo: 'HT-1' }, 4), { code: 'DUPLICATE_CONTRACT_NO' });
  failKind = null;
  const { id } = await svc.create({ ...GOOD, contractNo: 'HT-1' }, 4);
  assert.equal(db.state.contracts[0].contract_no, 'HT-1');
  await assert.rejects(svc.create({ ...GOOD, contractNo: 'HT-1' }, 4), { code: 'DUPLICATE_CONTRACT_NO' });
  await svc.create({ ...GOOD, contractNo: '', docNo: 'GW-1' }, 4);
  await svc.create({ ...GOOD, contractNo: '', docNo: 'GW-1' }, 4, '公文编号可重复、空编号不参与唯一判定');
  assert.equal(db.state.contracts.filter(c => c.contract_no === null).length, 2);
  // CAS：非法令牌、命中 0 行、正常提交
  for (const ev of [undefined, '0', '1.5', 'abc', NaN, -1]) {
    await assert.rejects(svc.update(id, GOOD, ev, 4), { code: 'VALIDATION_ERROR' }, String(ev));
  }
  db.state.updateChanges = 0;
  await assert.rejects(svc.update(id, GOOD, 1, 4), { code: 'STATE_CONFLICT' });
  db.state.updateChanges = 1;
  assert.deepEqual(await svc.update(id, GOOD, 1, 4), { ok: true, version: 2 });
  assert.equal(db.state.contracts.find(c => c.id === id).version, 2);
  // 编辑时把编号改成他人已占用值 → 业务重复码；DB 唯一键冲突 → 同样映射
  await svc.create({ ...GOOD, contractNo: 'HT-2' }, 4);
  await assert.rejects(svc.update(id, { ...GOOD, contractNo: 'HT-2' }, 2, 4),
    { code: 'DUPLICATE_CONTRACT_NO' });
  failKind = 'update';
  await assert.rejects(svc.update(id, { ...GOOD, contractNo: '' }, 2, 4),
    { code: 'DUPLICATE_CONTRACT_NO' }, '并发窗口 ER_DUP_ENTRY');
  failKind = 'other';
  await assert.rejects(svc.update(id, GOOD, 2, 4), /plain db error/, '非唯一键错误不吞不误映射');
  failKind = null;
  // 404 语义
  db.state.selectItems = [];
  await assert.rejects(svc.getById(999), { code: 'NOT_FOUND' });
  await assert.rejects(svc.summary(999), { code: 'NOT_FOUND' });
  await assert.rejects(svc.remove(999, 4), { code: 'NOT_FOUND' });
});

test('QA-C23 附件文件层与归属校验边界：黑名单、路径复核、MIME、跨合同/软删/联动零匹配', async () => {
  const cf = await load('src/utils/contractFile.js', {});
  assert.equal(cf.isDangerousFile('A.EXE', ''), true, '扩展名大小写不敏感');
  assert.equal(cf.isDangerousFile('a.txt', 'TEXT/HTML; charset=utf-8'), true);
  assert.equal(cf.isDangerousFile('a.txt', 'application/x-msdownload'), true);
  assert.equal(cf.isDangerousFile('../evil.sh', 'application/octet-stream'), true, '仅取末段判定仍命中');
  assert.equal(cf.isDangerousFile('a.txt', 'application/pdf; charset=x'), false, 'A-01 无格式白名单');
  assert.equal(cf.isDangerousFile('f.png', ''), false);
  const cleaned = cf.cleanOriginalName('a\x00b\r\n\tc"d'.repeat(30));
  assert.ok(cleaned.length <= 255);
  assert.ok(!/[\x00-\x1f\x7f\r\n"'`\\/]/.test(cleaned));
  assert.equal(cf.cleanOriginalName('///'), 'file');
  for (const bad of ['../../etc/passwd', 'contracts/1/abc', 'contracts/1/' + 'A'.repeat(48),
    'contracts/1/' + 'a'.repeat(47), 'contracts/x/' + 'a'.repeat(48), '', null]) {
    assert.throws(() => cf.absFromRelPath(bad), { code: 'INVALID_ATTACHMENT' }, String(bad));
  }
  assert.equal(cf.safeMime('APPLICATION/PDF; charset=utf-8'), 'application/pdf');
  assert.equal(cf.safeMime('text/html; charset=utf-8'), 'application/octet-stream');
  assert.equal(cf.safeMime('a'.repeat(101) + '/pdf'), 'application/octet-stream');
  assert.equal(cf.safeMime('bad mime'), 'application/octet-stream');
  const cd = cf.contentDisposition('合同"A".pdf', true);
  assert.ok(cd.startsWith('inline;') && cd.includes("filename*=UTF-8''"));
  assert.ok(!/[\r\n]/.test(cd));
  assert.equal(cf.downloadHeaders('application/pdf', 'a.pdf', true).inline, false);
  for (const c of Object.keys(cf.CATEGORIES)) assert.equal(cf.isKnownCategory(c), true);
  assert.equal(cf.requiresFinance('__proto__'), false, '原型链键不算已知类别');

  const { db } = contractDB();
  const svc = await load('src/services/contractAttachmentService.js', db);
  for (const fields of [
    { category: 'invoice_pdf', invoiceId: 'abc' },
    { category: 'invoice_pdf', invoiceId: 0 },
    { category: 'invoice_pdf', invoiceId: -1 },
    { category: 'payment_voucher', paymentId: 'abc' },
    { category: 'payment_voucher', invoiceId: 7 },
    { category: 'contract_file', paymentId: 9 },
    { category: 'payment_voucher', paymentId: 9, invoiceId: 7 },
    { category: '' },
    { category: 'toString' },
  ]) {
    await assert.rejects(svc.resolveUploadContext(1, fields), { code: 'INVALID_ATTACHMENT' }, JSON.stringify(fields));
  }
  assert.deepEqual(await svc.resolveUploadContext(1,
    { category: 'payment_voucher', paymentId: 9, invoiceId: '' }),
    { category: 'payment_voucher', invoiceId: null, paymentId: 9 }, '空串关联 id 按未填处理');
  db.state.invoices.push({ id: 88, contract_id: 2, invoice_date: '2026-01-01', amount: 1, version: 1 });
  await assert.rejects(svc.resolveUploadContext(1, { category: 'invoice_pdf', invoiceId: 88 }),
    { code: 'INVALID_ATTACHMENT' }, '记录不属该合同');
  await assert.rejects(svc.resolveUploadContext(999, { category: 'contract_file' }), { code: 'NOT_FOUND' });
  // 附件列表：类别空白归一、软删排除；软删联动零匹配不留日志
  db.state.attachments.push({
    id: 41, contract_id: 1, category: 'contract_file', invoice_id: null, payment_id: null,
    original_name: 'a.pdf', stored_name: 'd'.repeat(48), rel_path: 'contracts/1/' + 'd'.repeat(48),
    mime: 'application/pdf', size_bytes: 10, sha256: '0'.repeat(64), uploaded_by: 4,
    uploaded_at: '2026-01-01 09:00', deleted_at: null,
  });
  assert.equal((await svc.listAttachments(1, '')).length, 1, '空类别不过滤');
  assert.equal((await svc.listAttachments(1, '  contract_file  ')).length, 1, '类别 trim');
  assert.equal((await svc.listAttachments(1, '  ')).length, 1);
  await assert.rejects(svc.listAttachments(1, 'bad'), { code: 'VALIDATION_ERROR' });
  assert.equal(await svc.softDeleteByRef(1, 'invoice_pdf', 'invoiceId', 999, '2026-01-03 09:00', 4), 0);
  assert.equal(db.state.logs.filter(l => l.action === 'attachment.linked_delete').length, 0, '零匹配不写日志');
  await assert.rejects(svc.downloadAttachment(1, 41), { code: 'NOT_FOUND' }, '文件未落盘时 404');
  await assert.rejects(svc.downloadAttachment(2, 41), { code: 'NOT_FOUND' }, '跨合同 404');
  assert.deepEqual(await svc.softDelete(1, 41, 4), { ok: true });
  await assert.rejects(svc.downloadAttachment(1, 41), { code: 'NOT_FOUND' }, '软删后 404');
  assert.equal((await svc.listAttachments(1)).length, 0);
});

test('QA-C24 上传编排：恰好 20 文件成功、部分归位失败补偿、入库失败无孤儿、强制下载', async () => {
  const { db, setFailInsert } = contractDB();
  const calls = { mkdir: [], rename: [], unlink: [], stat: [] };
  let failSecondStream = false;
  let streamNo = 0;
  const fpStub = new vm.SyntheticModule(['mkdir', 'rename', 'stat', 'unlink'], function () {
    for (const k of Object.keys(calls)) this.setExport(k, async (...a) => {
      calls[k].push(a);
      if (k === 'stat') return { size: 10 };
    });
  });
  const fsStub = new vm.SyntheticModule(['createReadStream'], function () {
    this.setExport('createReadStream', () => {
      const n = ++streamNo;
      const h = {};
      const stream = { on: (ev, fn) => { h[ev] = fn; return stream; } };
      queueMicrotask(() => {
        if (failSecondStream && n === 2) h.error(new Error('read fail'));
        else { if (h.data) h.data(Buffer.from('abc')); if (h.end) h.end(); }
      });
      return stream;
    });
  });
  const svc = await load('src/services/contractAttachmentService.js', db, s => {
    if (s === 'node:fs/promises') return fpStub;
    if (s === 'node:fs') return fsStub;
    return undefined;
  });
  const file = (name = 'a.pdf') => ({ path: '/tmp/contract-upload-qa', filename: 'tmp',
    originalname: name, mimetype: 'application/pdf', size: 10 });
  // 第 2 个文件计算 sha256 失败 → 第 1 个已归位文件与两份临时文件均补偿删除
  failSecondStream = true;
  await assert.rejects(svc.uploadMany(1, [file(), file('b.png')], { category: 'contract_file' }, 4), /read fail/);
  assert.equal(calls.rename.length, 1);
  assert.equal(calls.unlink.filter(a => a[0].includes('/contracts/1/')).length, 1, '已归位文件被删除');
  assert.equal(calls.unlink.filter(a => a[0] === '/tmp/contract-upload-qa').length, 2, '临时区残留被清理');
  assert.equal(db.state.attachments.length, 0, '无孤儿元数据');
  assert.equal(db.state.logs.filter(l => l.action === 'attachment.upload').length, 0);
  // 恰好 20 文件（技术层上限边界）应成功
  failSecondStream = false;
  const items = await svc.uploadMany(1, Array.from({ length: 20 }, (_, i) => file('f' + i + '.pdf')),
    { category: 'contract_file' }, 4);
  assert.equal(items.length, 20);
  assert.equal(new Set(items.map(x => x.relPath)).size, 20, '随机存储名不重复');
  assert.equal(db.state.attachments.length, 20);
  assert.equal(db.state.logs.filter(l => l.action === 'attachment.upload').length, 20);
  assert.equal(calls.rename.length, 21);
  const before = calls.rename.length;
  await assert.rejects(svc.uploadMany(1, Array.from({ length: 21 }, () => file()),
    { category: 'contract_file' }, 4), { code: 'PAYLOAD_TOO_LARGE' });
  assert.equal(calls.rename.length, before, '超限在文件 IO 前拦截');
  // 强制下载：PDF 也转 attachment
  const d = await svc.downloadAttachment(1, items[0].id, true);
  assert.equal(d.inline, false);
  assert.ok(d.contentDisposition.startsWith('attachment;'));
  // 事务入库失败：本次归位文件与临时文件全清，已有 20 行不受影响
  calls.unlink.length = 0;
  setFailInsert(true);
  await assert.rejects(svc.uploadMany(1, [file()], { category: 'contract_file' }, 4), /DB down/);
  assert.equal(calls.unlink.filter(a => a[0].includes('/contracts/1/')).length, 1);
  assert.equal(calls.unlink.filter(a => a[0] === '/tmp/contract-upload-qa').length, 1);
  assert.equal(db.state.attachments.length, 20, '事务回滚后无孤儿元数据');
});

test('QA-C25 记录服务边界：空串口径、方向/标记归一化、CAS、0→1 记账标记留痕与不重复留痕', async () => {
  const { db } = contractDB();
  const svc = await load('src/services/contractRecordService.js', db);
  const date = await load('src/utils/date.js', {});
  const today = date.serverToday();
  assert.deepEqual(svc.normalizePayment({ docNo: '  ', amount: '0.01', payeeParty: '  ',
    direction: '', paymentDate: today, handedToFinance: '1', remark: ' ' }),
    { docNo: '', amount: '0.01', payeeParty: '', direction: null,
      paymentDate: today, handedToFinance: 1, remark: null }, 'DDL NOT NULL 字段以 \'\' 表未填');
  assert.equal(svc.normalizePayment({ docNo: '', amount: '1', payeeParty: '', direction: ' 收款 ',
    paymentDate: today, handedToFinance: true }).direction, '收款');
  assert.equal(svc.normalizePayment({ docNo: '', amount: '1', payeeParty: '', direction: '',
    paymentDate: today, handedToFinance: '0' }).handedToFinance, 0);
  assert.throws(() => svc.normalizePayment({ docNo: '', amount: '1', payeeParty: '', direction: '',
    paymentDate: today, handedToFinance: 2 }), { code: 'VALIDATION_ERROR' });
  assert.throws(() => svc.normalizePayment({ docNo: '', amount: '1.234', payeeParty: '', direction: '',
    paymentDate: today }), { code: 'VALIDATION_ERROR' }, '金额最多两位');
  assert.throws(() => svc.normalizePayment({ docNo: '', amount: '1', payeeParty: '', direction: '',
    paymentDate: '2099-01-01' }), { code: 'FUTURE_DATE' });
  assert.throws(() => svc.normalizeInvoice({ invoiceDate: '2099-01-01', amount: '1' }),
    { code: 'FUTURE_DATE' }, '开票时间用日期且不得未来');
  for (const fn of [() => svc.createRecord('bogus', 1, {}, 4),
    () => svc.updateRecord('bogus', 1, 1, {}, 4),
    () => svc.deleteRecord('bogus', 1, 1, 4)]) {
    await assert.rejects(fn(), { code: 'VALIDATION_ERROR' }, '非法记录类型');
  }
  await assert.rejects(svc.listInvoices(999), { code: 'NOT_FOUND' });
  await assert.rejects(svc.listPayments(999), { code: 'NOT_FOUND' });
  assert.equal((await svc.listPayments(1, { direction: '' })).length, 1, '空方向不筛选');
  assert.equal((await svc.listPayments(1, { direction: ' 收款 ' })).length, 0);
  await assert.rejects(svc.listPayments(1, { direction: 'bad' }), { code: 'VALIDATION_ERROR' });
  // 记账标记 0→1：写操作人/时间 + 独立留痕；1→1 不变时沿用原时间且不重复留痕
  const body = { expectedVersion: 1, docNo: '', amount: '200', payeeParty: '', direction: null,
    paymentDate: '2026-01-11', handedToFinance: 1, remark: '' };
  const r1 = await svc.updateRecord('payment', 1, 9, body, 4);
  assert.equal(r1.financeFlagChanged, true);
  const row = db.state.payments.find(x => x.id === 9);
  assert.equal(row.finance_handed_by, 4);
  assert.ok(row.finance_handed_at);
  const flags = db.state.logs.filter(l => l.action === 'payment.finance_flag');
  assert.equal(flags.length, 1);
  const fd = JSON.parse(flags[0].detail);
  assert.equal(fd.before, 0);
  assert.equal(fd.after, 1);
  assert.equal(fd.actorId, 4);
  assert.ok(fd.at);
  const r2 = await svc.updateRecord('payment', 1, 9, { ...body, expectedVersion: 2 }, 4);
  assert.equal(r2.financeFlagChanged, false);
  assert.equal(db.state.payments.find(x => x.id === 9).finance_handed_at, row.finance_handed_at);
  assert.equal(db.state.logs.filter(l => l.action === 'payment.finance_flag').length, 1);
  db.state.updateChanges = 0;
  await assert.rejects(svc.updateRecord('payment', 1, 9, { ...body, expectedVersion: 3 }, 4),
    { code: 'STATE_CONFLICT' }, '收付款同样走 version CAS');
  db.state.updateChanges = 1;
  // 开票记录不要求发票附件
  db.queryLog.length = 0;
  await svc.createRecord('invoice', 1, { invoiceDate: '2026-03-01', amount: '1' }, 4);
  assert.equal(db.queryLog.some(q => q.sql.includes('contract_attachments')), false, '发票附件非必传');
});

test('QA-C26 静态独立核查：DDL 双份一致、挂载/脚本序、全局命名、ERR、CSS、bash -n、零回归', async () => {
  const ROOT = fileURLToPath(new URL('..', import.meta.url));
  const blocks = (s) => {
    const out = new Map();
    const re = /CREATE TABLE IF NOT EXISTS (\w+) \([\s\S]*?\) ENGINE=InnoDB[^;]*;/g;
    for (const m of s.matchAll(re)) out.set(m[1], m[0].replace(/\s+/g, ' ').trim());
    return out;
  };
  const mig = await read('scripts/migrate-contract.sql');
  const a = blocks(mig);
  const b = blocks(await read('scripts/init.sql'));
  assert.equal(a.size, 6);
  assert.equal(b.size, 6, 'init.sql 同步追加 6 张表');
  for (const [table, ddl] of a) {
    assert.equal(b.get(table), ddl, '迁移与全量初始化 DDL 不一致: ' + table);
    assert.match(ddl, /ENGINE=InnoDB DEFAULT CHARSET=utf8mb4/);
  }
  for (const t of ['contracts', 'contract_invoices', 'contract_payments']) {
    assert.match(a.get(t), /version\s+INT\s+NOT NULL DEFAULT 1/, t + ' 有 CAS 列');
  }
  assert.match(a.get('contract_payments'), /doc_no\s+VARCHAR\(100\)\s+NOT NULL/);
  assert.match(a.get('contract_payments'), /payee_party\s+VARCHAR\(200\)\s+NOT NULL/);
  assert.match(a.get('contract_payments'), /direction\s+VARCHAR\(10\)\s+NULL DEFAULT NULL/);
  assert.match(mig, /ON DELETE RESTRICT/);
  assert.match(mig, /uk_contract_no  UNIQUE/);
  assert.ok(!/FOREIGN KEY \(invoice_id\)|FOREIGN KEY \(payment_id\)/.test(mig), '悬挂引用不设 FK');
  assert.doesNotMatch(mig, /^\s*(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/im, '只建表不迁数据');
  // 挂载顺序：json → session → 现有 /api/* → /api/contracts → /api 404 → static → errorHandler
  const server = await read('server.js');
  const order = ["app.use(express.json())", "app.use(sessionParser)",
    "app.use('/api/integrations', integrationRoutes)", "app.use('/api/contracts', contractRoutes)",
    "app.use('/api', notFoundHandler)", "app.use(express.static('public'))", "app.use(errorHandler)"];
  let prev = -1;
  for (const token of order) {
    const i = server.indexOf(token);
    assert.ok(i > prev, '挂载顺序错乱或缺失: ' + token);
    prev = i;
  }
  assert.ok(server.indexOf("import contractRoutes from './src/routes/contracts.js';") > 0);
  // 脚本顺序、无重复、无全局命名冲突（classic script 共享全局词法环境）
  const html = await read('public/index.html');
  const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(scripts).size, scripts.length, '无重复脚本引用');
  assert.equal(scripts.at(-1), '/js/app.js');
  assert.ok(scripts.indexOf('/js/views-contract.js') > scripts.indexOf('/js/api.js'));
  assert.ok(scripts.indexOf('/js/views-contract.js') < scripts.indexOf('/js/app.js'));
  assert.ok(scripts.indexOf('/vendor/xlsx.full.min.js') < scripts.indexOf('/js/app.js'));
  const names = new Map();
  for (const s of scripts.filter(x => x.startsWith('/js/'))) {
    const code = await read('public' + s);
    for (const m of code.matchAll(/^(?:const|let|var|class|function|async function)\s+([A-Za-z_$][\w$]*)/gm)) {
      assert.ok(!names.has(m[1]), '全局命名冲突: ' + m[1] + ' (' + names.get(m[1]) + ' / ' + s + ')');
      names.set(m[1], s);
    }
  }
  assert.ok(names.size > 100, '全局声明已全量扫描');
  // ERR 三码追加在既有码之后、INTERNAL 之前；fail-fast 未破坏
  const { ERR, err } = await load('src/utils/http.js', {});
  assert.deepEqual(Object.keys(ERR).slice(-4),
    ['DUPLICATE_CONTRACT_NO', 'INVALID_ATTACHMENT', 'FILE_TOO_LARGE', 'INTERNAL']);
  assert.equal(ERR.DUPLICATE_CONTRACT_NO.status, 400);
  assert.equal(ERR.INVALID_ATTACHMENT.status, 400);
  assert.equal(ERR.FILE_TOO_LARGE.status, 413);
  assert.throws(() => err('NOT_REGISTERED_QA'), /未注册错误码/);
  // api.js 既有封装零改动
  const api = await read('public/js/api.js');
  assert.match(api, /^const request = \(method, path, body\) => fetch\(path, \{/m);
  assert.match(api, /if \(res\.status === 401\) \{\s*_onSessionExpired\(\);/);
  for (const line of ["  get: p => request('GET', p),", "  post: (p, b) => request('POST', p, b || {}),",
    "  put: (p, b) => request('PUT', p, b || {}),", "  del: p => request('DELETE', p),"]) {
    assert.ok(api.includes(line), '既有方法被改: ' + line);
  }
  const css = await read('public/css/style.css');
  assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length, 'CSS 括号配平');
  for (const f of ['scripts/backup.sh', 'scripts/smoke.sh', 'scripts/deploy/release-contract.sh']) {
    execFileSync('bash', ['-n', f], { cwd: ROOT });
  }
  assert.match(await read('scripts/deploy/release-contract.sh'), /--exclude data\//);
  assert.match(await read('scripts/backup.sh'), /data\/contracts/);
  // Q-06 后续（2026-12-16）：通用 deploy.sh 已补齐 --exclude 'data/'，避免 --delete 删服务器附件；
  // 断言只依赖文件内容而非 git diff，使提交前后均稳定，且不硬编码服务器 IP。
  const deploySh = await read('scripts/deploy/deploy.sh');
  assert.match(deploySh, /rsync -avz --delete/, '通用发版仍使用 --delete');
  assert.match(deploySh, /--exclude 'data\/'/, '通用发版必须排除 data/（防删附件）');
  const execLines = deploySh.split('\n').filter(l => !/^\s*#/.test(l));
  assert.ok(!execLines.some(l => l.includes('--delete-excluded')), '不得启用 --delete-excluded');
  // 连接信息变量齐全即可，不依赖 SERVER_HOST 的具体值（模板占位符或本机实际配置都能通过）
  for (const k of ['SERVER_USER', 'SERVER_HOST', 'SERVER_PORT', 'APP_DIR', 'APP_USER']) {
    assert.match(deploySh, new RegExp('^' + k + '="[^"]+"', 'm'), '连接信息变量缺失或为空: ' + k);
  }
  assert.equal(execFileSync('git', ['diff', '--', 'tests/regressions.test.mjs'],
    { cwd: ROOT, encoding: 'utf8' }).trim(), '', '回归用例文件零改动');
});

test('QA-C27 前端表单口径：编号/单位不预填、甲乙方下拉候选、方向可空、日期控件、空值不显 undefined', async () => {
  const captured = [];
  const fakeEl = () => ({
    className: '', textContent: '', href: '', download: '', value: '', checked: false,
    files: [], style: {}, appendChild() {}, addEventListener() {}, click() {}, remove() {},
  });
  const ctx = vm.createContext({
    console, URL, URLSearchParams, Blob: class {}, FormData: class {},
    setTimeout: () => {}, __html: captured,
    fetch: () => Promise.resolve({ status: 200, ok: true, json: async () => ({}), blob: async () => ({}) }),
    window: { location: { href: 'http://localhost:3456/' }, open: () => {} },
    document: {
      querySelector: s => s === '#toast-root' ? fakeEl() : null,
      querySelectorAll: () => [], createElement: () => fakeEl(), body: { appendChild: () => {} },
    },
  });
  for (const f of ['public/js/util.js', 'public/js/ui.js', 'public/js/api.js', 'public/js/views-contract.js']) {
    new vm.Script(await read(f), { filename: f }).runInContext(ctx);
  }
  vm.runInContext(`
    state.today = '2026-12-16';
    state.contractPerm = {view:1,edit:1,upload:1,finance:1};
    openModal = (t, h) => { __html.push({title:t, html:h});
      return { querySelector: () => ({ value:'', textContent:'', checked:false, files:[], addEventListener(){} }) }; };
  `, ctx);
  const run = expr => vm.runInContext(expr, ctx);
  const last = () => captured.at(-1).html;
  // 新增收付款：公文编号/单位不预填，甲乙方为下拉候选，方向默认「未选择」
  run("ctOpenPaymentForm({id:1, partyA:'甲方单位', partyB:'乙方单位'}, null)");
  assert.match(last(), /<input id="ctp-docno" value=""/, 'docNo 手填不带出');
  assert.match(last(), /<input id="ctp-party" list="ctp-parties" value=""/, '单位默认不预填');
  assert.match(last(), /<option value="甲方单位"><\/option><option value="乙方单位"><\/option>/);
  assert.match(last(), /<option value="" selected>未选择<\/option>/, '方向可空');
  assert.match(last(), /<input type="date" id="ctp-date"/, '有 paymentDate 日期控件');
  assert.match(last(), /<input type="checkbox" id="ctp-finance"/);
  // 编辑已有记录时仍按 ctVal('') 口径，不出现 undefined
  run("ctOpenPaymentForm({id:1, partyA:'甲方单位', partyB:'乙方单位'}, {id:9, docNo:'', payeeParty:'', direction:null, amount:200, paymentDate:'2026-01-11'})");
  assert.ok(!last().includes('undefined'));
  assert.match(last(), /<input id="ctp-docno" value=""/);
  // 开票时间用日期；合同编号/公文编号非必填
  run('ctOpenInvoiceForm(1, null)');
  assert.match(last(), /<input type="date" id="cti-date"/);
  assert.match(last(), /发票附件非必传/);
  run('ctOpenContractForm(null)');
  assert.match(last(), /<input id="ctc-no" value=""/);
  assert.match(last(), /<input id="ctc-docno" value=""/);
  assert.match(last(), /合同编号（可空，填写时唯一）/);
  assert.match(last(), /公文编号（可空）/);
  assert.ok(!/id="ctc-no"[^>]*required/.test(last()), '编号不触发必填');
  // 空值口径与超额仅提示
  assert.equal(run("ctVal('')"), '');
  assert.equal(run("ctVal(null)"), '');
  assert.equal(run("ctDash('')"), '<span class="muted">—</span>');
  const src = await read('public/js/views-contract.js');
  assert.match(src, /const over = Number\(summary\.invoicedTotal\)/);
  assert.match(src, /仅提示，不拦截保存/, 'AC-07 超额仅提示');
});

/* ---------------- QA P1 修复回归：合同列表委托监听幂等 ---------------- */
test('C-21 合同列表委托监听幂等：连续渲染不累积、单次点击只触发一次 renderView', async () => {
  const renders = [];
  const makeEl = () => ({
    value: '', textContent: '', innerHTML: '', className: '', style: {}, dataset: {},
    checked: false, __listeners: {},
    addEventListener(ev, fn) { (this.__listeners[ev] || (this.__listeners[ev] = [])).push(fn); },
    removeEventListener() {}, appendChild() {}, click() {}, remove() {},
    querySelector() { return makeEl(); }, querySelectorAll() { return []; }, closest() { return null; },
  });
  const ctx = vm.createContext({
    console, URL, URLSearchParams, Blob: class {}, FormData: class {}, setTimeout: () => {},
    __renders: renders,
    fetch: () => Promise.resolve({ status: 200, ok: true, json: async () => ({}), blob: async () => ({}) }),
    window: { location: { href: 'http://localhost:3456/' } },
    document: {
      querySelector: () => makeEl(), querySelectorAll: () => [],
      createElement: () => makeEl(), body: { appendChild: () => {} },
    },
  });
  for (const f of ['public/js/util.js', 'public/js/ui.js', 'public/js/api.js', 'public/js/views-contract.js']) {
    new vm.Script(await read(f), { filename: f }).runInContext(ctx);
  }
  vm.runInContext(`
    state.today = '2026-12-16'; state.view = 'contract';
    state.contractPerm = {view:1,edit:1,upload:1,finance:1};
    toast = () => {}; renderView = () => __renders.push(1);
    api.get = async () => ({items:[{id:1,name:'合同A',amount:100,invoicedTotal:0,
      paidTotal:0,attachmentCount:0,version:1}], page:1, pageSize:20, total:1});
  `, ctx);
  const main = makeEl();
  ctx.__main = main;
  for (let i = 0; i < 3; i++) await vm.runInContext('renderContractList(__main)', ctx);
  assert.equal((main.__listeners.click || []).length, 0, '不得用 addEventListener 累积绑定');
  assert.equal(typeof main.onclick, 'function', '改用幂等的 onclick 赋值');
  renders.length = 0;
  await main.onclick({ target: { closest: () => ({ dataset: { act: 'ct-detail', id: '1' } }) } });
  assert.equal(renders.length, 1, '一次点击只触发一次 renderView');
  // 切走视图后残留处理器应失效
  vm.runInContext("state.view = 'base'; contractState.detailId = null;", ctx);
  renders.length = 0;
  await main.onclick({ target: { closest: () => ({ dataset: { act: 'ct-detail', id: '1' } }) } });
  assert.equal(renders.length, 0, '其它视图不消费合同委托');
  const src = await read('public/js/views-contract.js');
  assert.match(src, /main\.onclick = async e =>/);
  assert.ok(!src.includes("main.addEventListener('click'"), '不得回退到累积绑定');
});
