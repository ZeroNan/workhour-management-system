// 合同主数据：CRUD、日期/金额/编号校验、唯一筛选构造器、服务端分页、SQL 侧汇总、
// version 乐观锁（CAS）、关联删除检查、按筛选全量导出。
// K-02 全部参数化 SQL；K-04 汇总一律 SQL 侧聚合；K-07 列表与导出共用唯一筛选构造器；
// K-11 expectedVersion 回传、命中 0 行 → 409 STATE_CONFLICT。
import db from '../db.js';
import { err } from '../utils/http.js';
import { isValidDateStr, nowStr, serverToday } from '../utils/date.js';
import { log, ACTION, parsePaging } from './contractAuditService.js';

const MAX_AMOUNT = 999999999999.99;
const AMOUNT_RE = /^\d+(\.\d{1,2})?$/;
const BOUND_RE = /^\d+(\.\d{1,2})?$/;

/** 筛选白名单（统一小驼峰，与前端筛选状态对象字段同名；未知键忽略）。 */
export const FILTER_KEYS = Object.freeze([
  'name', 'contractNo', 'docNo', 'partyA', 'partyB',
  'signDateFrom', 'signDateTo', 'amountMin', 'amountMax',
]);

// 列表 / 详情 / 导出共用的列集合：汇总与附件数在同条 SQL 的派生表内聚合，避免 N+1。
const SELECT_COLUMNS = `
  SELECT c.id, c.name, c.contract_no AS contractNo, c.doc_no AS docNo, c.amount,
         c.sign_date AS signDate, c.start_date AS startDate, c.end_date AS endDate,
         c.party_a AS partyA, c.party_b AS partyB, c.remark, c.version,
         c.created_by AS createdBy, c.updated_by AS updatedBy,
         c.created_at AS createdAt, c.updated_at AS updatedAt,
         COALESCE(inv.invoiced_total, 0) AS invoicedTotal,
         COALESCE(pay.paid_total, 0)     AS paidTotal,
         COALESCE(att.attachment_count, 0) AS attachmentCount
  FROM contracts c
  LEFT JOIN (SELECT contract_id, SUM(amount) AS invoiced_total FROM contract_invoices GROUP BY contract_id) inv
         ON inv.contract_id = c.id
  LEFT JOIN (SELECT contract_id, SUM(amount) AS paid_total FROM contract_payments GROUP BY contract_id) pay
         ON pay.contract_id = c.id
  LEFT JOIN (SELECT contract_id, COUNT(*) AS attachment_count
               FROM contract_attachments WHERE deleted_at IS NULL GROUP BY contract_id) att
         ON att.contract_id = c.id`;
const ORDER_BY = ' ORDER BY c.sign_date DESC, c.id DESC';

/** LIKE 通配符转义（MySQL 默认反斜杠转义）。 */
function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (ch) => '\\' + ch);
}

function present(value) {
  return value !== undefined && value !== null && String(value).trim() !== '';
}

function requiredText(value, max, label) {
  const s = String(value === undefined || value === null ? '' : value).trim().slice(0, max);
  if (!s) throw err('VALIDATION_ERROR', `${label}不能为空`);
  return s;
}

/** 空串统一存 NULL（K-08）；非必填字段按长度截断。 */
function optionalText(value, max) {
  const s = String(value === undefined || value === null ? '' : value).trim().slice(0, max);
  return s || null;
}

/**
 * 金额：DECIMAL(14,2)，> 0、最多两位小数、拒绝负数/科学计数/非数字。
 * 返回规范化字符串，用参数化写入避免 JS 浮点误差。
 */
export function normalizeAmount(value, label = '金额') {
  const s = String(value === undefined || value === null ? '' : value).trim();
  if (!AMOUNT_RE.test(s)) throw err('VALIDATION_ERROR', `${label}须为大于 0 且最多两位小数的数字`);
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_AMOUNT) {
    throw err('VALIDATION_ERROR', `${label}超出允许范围（> 0 且 ≤ ${MAX_AMOUNT}）`);
  }
  return s;
}

/** 业务日期：严格真实日历日，且不得晚于服务端今天。 */
export function normalizeDate(value, label) {
  const s = String(value === undefined || value === null ? '' : value).trim();
  if (!isValidDateStr(s)) throw err('VALIDATION_ERROR', `${label}格式非法，应为 YYYY-MM-DD`);
  if (s > serverToday()) throw err('FUTURE_DATE', `${label}不得晚于今天`);
  return s;
}

function parseId(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw err('VALIDATION_ERROR', '合同 id 非法');
  return id;
}

/**
 * 主数据归一化与校验（小驼峰入参 → 小驼峰规范对象）。
 * @param {object} body
 * @returns {{name:string, contractNo:string|null, docNo:string|null, amount:string,
 *            signDate:string, startDate:string, endDate:string, partyA:string,
 *            partyB:string, remark:string|null}}
 */
export function normalizePayload(body) {
  const b = body || {};
  const p = {
    name: requiredText(b.name, 200, '合同名称'),
    contractNo: optionalText(b.contractNo, 100),
    docNo: optionalText(b.docNo, 100),
    amount: normalizeAmount(b.amount),
    signDate: normalizeDate(b.signDate, '签订日期'),
    startDate: normalizeDate(b.startDate, '开始日期'),
    endDate: normalizeDate(b.endDate, '结束日期'),
    partyA: requiredText(b.partyA, 200, '甲方'),
    partyB: requiredText(b.partyB, 200, '乙方'),
    remark: optionalText(b.remark, 65535),
  };
  if (p.startDate > p.endDate) throw err('VALIDATION_ERROR', '开始日期不得晚于结束日期');
  return p;
}

/**
 * 唯一筛选构造器（K-07）：只认 FILTER_KEYS 白名单，未知键忽略，全部参数化。
 * 列表、导出、COUNT 共用此处产出的 where 与 params。
 * @param {object} raw req.query（小驼峰）
 * @returns {{where: string, params: (string|number)[]}}
 */
export function buildContractFilter(raw) {
  const q = raw || {};
  const clauses = [];
  const params = [];
  const like = (column, key) => {
    if (!present(q[key])) return;
    clauses.push(`${column} LIKE ?`);
    params.push('%' + escapeLike(String(q[key]).trim()) + '%');
  };
  like('c.name', 'name');
  like('c.contract_no', 'contractNo');
  like('c.doc_no', 'docNo');
  like('c.party_a', 'partyA');
  like('c.party_b', 'partyB');
  if (present(q.signDateFrom)) {
    const d = String(q.signDateFrom).trim();
    if (!isValidDateStr(d)) throw err('VALIDATION_ERROR', '签订日期起格式非法，应为 YYYY-MM-DD');
    clauses.push('c.sign_date >= ?');
    params.push(d);
  }
  if (present(q.signDateTo)) {
    const d = String(q.signDateTo).trim();
    if (!isValidDateStr(d)) throw err('VALIDATION_ERROR', '签订日期止格式非法，应为 YYYY-MM-DD');
    clauses.push('c.sign_date <= ?');
    params.push(d);
  }
  for (const [key, operator] of [['amountMin', '>='], ['amountMax', '<=']]) {
    if (!present(q[key])) continue;
    const s = String(q[key]).trim();
    if (!BOUND_RE.test(s) || Number(s) > MAX_AMOUNT) {
      throw err('VALIDATION_ERROR', `${key} 须为最多两位小数的非负数字`);
    }
    clauses.push(`c.amount ${operator} ?`);
    params.push(s);
  }
  return { where: clauses.length ? ' WHERE ' + clauses.join(' AND ') : '', params };
}

/** 服务端分页列表：total 为筛选全量，稳定排序 sign_date DESC, id DESC。 */
export async function listPaged(raw = {}) {
  const { page, pageSize } = parsePaging(raw);
  const { where, params } = buildContractFilter(raw);
  const count = await db.prepare('SELECT COUNT(*) AS total FROM contracts c' + where).get(...params);
  const items = await db.prepare(SELECT_COLUMNS + where + ORDER_BY + ' LIMIT ? OFFSET ?')
    .all(...params, pageSize, (page - 1) * pageSize);
  return { items, page, pageSize, total: Number((count && count.total) || 0) };
}

/**
 * 台账导出：与列表完全相同的筛选参数、同一构造器、不带 LIMIT/OFFSET。
 * Q-04 本期不设行数上限；total 恒等于 items.length（AC-08）。
 */
export async function exportAll(raw = {}) {
  const { where, params } = buildContractFilter(raw);
  const items = await db.prepare(SELECT_COLUMNS + where + ORDER_BY).all(...params);
  return { items, total: items.length, generatedAt: nowStr() };
}

/** 详情：主数据 + version/expectedVersion + 汇总差额 + 附件数 + 甲乙方（供下拉）。 */
export async function getById(value) {
  const id = parseId(value);
  const row = await db.prepare(SELECT_COLUMNS + ' WHERE c.id = ?').get(id);
  if (!row) throw err('NOT_FOUND', '合同不存在');
  return {
    ...row,
    expectedVersion: row.version,
    invoiceDiff: Number(row.amount) - Number(row.invoicedTotal),
    paymentDiff: Number(row.amount) - Number(row.paidTotal),
  };
}

/** 汇总：全部在 SQL 侧聚合（方向可空 → 收付款按总额口径，不做收/付拆分）。 */
export async function summary(value) {
  const id = parseId(value);
  const row = await db.prepare(`
    SELECT c.amount,
           (SELECT COALESCE(SUM(i.amount), 0) FROM contract_invoices i WHERE i.contract_id = c.id) AS invoicedTotal,
           (SELECT COALESCE(SUM(p.amount), 0) FROM contract_payments p WHERE p.contract_id = c.id) AS paidTotal,
           c.amount - (SELECT COALESCE(SUM(i.amount), 0) FROM contract_invoices i WHERE i.contract_id = c.id) AS invoiceDiff,
           c.amount - (SELECT COALESCE(SUM(p.amount), 0) FROM contract_payments p WHERE p.contract_id = c.id) AS paymentDiff
    FROM contracts c WHERE c.id = ?`).get(id);
  if (!row) throw err('NOT_FOUND', '合同不存在');
  return {
    amount: Number(row.amount),
    invoicedTotal: Number(row.invoicedTotal),
    paidTotal: Number(row.paidTotal),
    invoiceDiff: Number(row.invoiceDiff),
    paymentDiff: Number(row.paymentDiff),
  };
}

/** 合同编号填写时唯一（空串已归一为 NULL，MySQL UNIQUE 允许多 NULL）。 */
async function assertNoDuplicate(contractNo, excludeId) {
  if (contractNo === null) return;
  const row = excludeId === null || excludeId === undefined
    ? await db.prepare('SELECT id FROM contracts WHERE contract_no = ?').get(contractNo)
    : await db.prepare('SELECT id FROM contracts WHERE contract_no = ? AND id != ?').get(contractNo, excludeId);
  if (row) throw err('DUPLICATE_CONTRACT_NO', '合同编号已存在');
}

/** 并发窗口内的唯一键冲突也映射为业务错误码，避免落到 500 INTERNAL。 */
function mapDuplicate(e) {
  if (e && (e.code === 'ER_DUP_ENTRY' || e.errno === 1062)
      && String(e.sqlMessage || '').includes('contract_no')) {
    return err('DUPLICATE_CONTRACT_NO', '合同编号已存在');
  }
  return e;
}

const createTx = db.transaction(async (body, actorId) => {
  const p = normalizePayload(body);
  await assertNoDuplicate(p.contractNo, null);
  const info = await db.prepare(`
    INSERT INTO contracts
      (name, contract_no, doc_no, amount, sign_date, start_date, end_date,
       party_a, party_b, remark, version, created_by, updated_by, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,1,?,NULL,?,NULL)`).run(
    p.name, p.contractNo, p.docNo, p.amount, p.signDate, p.startDate, p.endDate,
    p.partyA, p.partyB, p.remark, actorId, nowStr(),
  );
  const id = info.lastInsertRowid;
  await log({
    contractId: id, action: ACTION.CONTRACT_CREATE, targetType: 'contract',
    targetId: id, actorId, detail: { after: p },
  });
  return { id, version: 1 };
});

/** 新建合同（EDIT）；操作人取 req.user.id，忽略 body 声明。 */
export async function create(body, actorId) {
  try {
    return await createTx(body, actorId);
  } catch (e) {
    throw mapDuplicate(e);
  }
}

const updateTx = db.transaction(async (value, body, expectedVersion, actorId) => {
  const id = parseId(value);
  const ev = Number(expectedVersion);
  if (!Number.isInteger(ev) || ev < 1) {
    throw err('VALIDATION_ERROR', 'expectedVersion 须为不小于 1 的整数');
  }
  const existing = await db.prepare('SELECT id, version FROM contracts WHERE id = ?').get(id);
  if (!existing) throw err('NOT_FOUND', '合同不存在');
  const p = normalizePayload(body);
  await assertNoDuplicate(p.contractNo, id);
  const result = await db.prepare(`
    UPDATE contracts SET name=?, contract_no=?, doc_no=?, amount=?, sign_date=?, start_date=?,
      end_date=?, party_a=?, party_b=?, remark=?, version = version + 1,
      updated_by=?, updated_at=?
    WHERE id = ? AND version = ?`).run(
    p.name, p.contractNo, p.docNo, p.amount, p.signDate, p.startDate, p.endDate,
    p.partyA, p.partyB, p.remark, actorId, nowStr(), id, ev,
  );
  if (result.changes === 0) throw err('STATE_CONFLICT', '合同已被他人修改，请刷新后重试');
  await log({
    contractId: id, action: ACTION.CONTRACT_UPDATE, targetType: 'contract',
    targetId: id, actorId, detail: { expectedVersion: ev, after: p },
  });
  return { ok: true, version: ev + 1 };
});

/** 编辑主数据（EDIT）：version 条件更新为 CAS 令牌，命中 0 行 → 409。 */
export async function update(value, body, expectedVersion, actorId) {
  try {
    return await updateTx(value, body, expectedVersion, actorId);
  } catch (e) {
    throw mapDuplicate(e);
  }
}

const removeTx = db.transaction(async (value, actorId) => {
  const id = parseId(value);
  const row = await db.prepare('SELECT id FROM contracts WHERE id = ?').get(id);
  if (!row) throw err('NOT_FOUND', '合同不存在');
  // 附件按全量行检查（含软删除行）：附件行永不物理删除且 FK 为 ON DELETE RESTRICT，
  // 若仅检查有效附件会漏掉软删行，导致 DELETE 触发数据库外键错误。
  const rel = await db.prepare(`
    SELECT (SELECT COUNT(*) FROM contract_invoices     WHERE contract_id = ?) AS invoices,
           (SELECT COUNT(*) FROM contract_payments      WHERE contract_id = ?) AS payments,
           (SELECT COUNT(*) FROM contract_attachments   WHERE contract_id = ?) AS attachments`).get(id, id, id);
  if (rel && (Number(rel.invoices) > 0 || Number(rel.payments) > 0 || Number(rel.attachments) > 0)) {
    throw err('REFERENCED', '合同存在关联数据，不能删除');
  }
  await db.prepare('DELETE FROM contracts WHERE id = ?').run(id);
  // contract_audit_log.contract_id 无 FK，合同删除后日志仍留存。
  await log({
    contractId: id, action: ACTION.CONTRACT_DELETE, targetType: 'contract',
    targetId: id, actorId, detail: { contractId: id },
  });
  return { ok: true };
});

/** 删除合同（EDIT）：有关联数据先 409 REFERENCED；无关联则事务内删除 + 日志。 */
export async function remove(value, actorId) {
  return removeTx(value, actorId);
}
