// 开票 / 收付款记录：多次增删改、version CAS、日期/金额校验、方向可空与单位口径、
// 记账标记操作人/时间留痕、删除记录事务内联动附件软删除。
// K-06 操作人取 req.user.id；K-11 updated_at 仅留痕；K-13 记录增删改归 FINANCE、读取归 VIEW。
import db from '../db.js';
import { err } from '../utils/http.js';
import { nowStr } from '../utils/date.js';
import { normalizeAmount, normalizeDate } from './contractService.js';
import { log, ACTION } from './contractAuditService.js';
import { softDeleteByRef } from './contractAttachmentService.js';

const SPECS = Object.freeze({
  invoice: {
    table: 'contract_invoices', dateKey: 'invoiceDate', category: 'invoice_pdf',
    refKey: 'invoiceId', targetType: 'invoice',
    create: ACTION.INVOICE_CREATE, update: ACTION.INVOICE_UPDATE, remove: ACTION.INVOICE_DELETE,
  },
  payment: {
    table: 'contract_payments', dateKey: 'paymentDate', category: 'payment_voucher',
    refKey: 'paymentId', targetType: 'payment',
    create: ACTION.PAYMENT_CREATE, update: ACTION.PAYMENT_UPDATE, remove: ACTION.PAYMENT_DELETE,
  },
});

const INSERT_SQL = {
  invoice: `INSERT INTO contract_invoices
    (contract_id, invoice_date, amount, remark, version, created_by, updated_by, created_at, updated_at)
    VALUES (?,?,?,?,1,?,NULL,?,NULL)`,
  payment: `INSERT INTO contract_payments
    (contract_id, doc_no, amount, payee_party, direction, payment_date, handed_to_finance,
     finance_handed_at, finance_handed_by, remark, version, created_by, updated_by, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,1,?,NULL,?,NULL)`,
};
const UPDATE_SQL = {
  invoice: `UPDATE contract_invoices SET invoice_date=?, amount=?, remark=?,
    version = version + 1, updated_by=?, updated_at=?
    WHERE id = ? AND contract_id = ? AND version = ?`,
  payment: `UPDATE contract_payments SET doc_no=?, amount=?, payee_party=?, direction=?,
    payment_date=?, handed_to_finance=?, finance_handed_at=?, finance_handed_by=?, remark=?,
    version = version + 1, updated_by=?, updated_at=?
    WHERE id = ? AND contract_id = ? AND version = ?`,
};
const LIST_SQL = {
  invoice: `SELECT id, contract_id AS contractId, invoice_date AS invoiceDate, amount, remark,
    version, created_by AS createdBy, updated_by AS updatedBy, created_at AS createdAt, updated_at AS updatedAt
    FROM contract_invoices WHERE contract_id = ? ORDER BY invoice_date DESC, id DESC`,
  payment: `SELECT id, contract_id AS contractId, doc_no AS docNo, amount,
    payee_party AS payeeParty, direction, payment_date AS paymentDate,
    handed_to_finance AS handedToFinance, finance_handed_at AS financeHandedAt,
    finance_handed_by AS financeHandedBy, remark, version, created_by AS createdBy,
    updated_by AS updatedBy, created_at AS createdAt, updated_at AS updatedAt
    FROM contract_payments WHERE contract_id = ? AND (? IS NULL OR direction = ?)
    ORDER BY payment_date DESC, id DESC`,
};

function parseId(value, label) {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw err('VALIDATION_ERROR', `${label}非法`);
  return id;
}

async function assertContract(contractId) {
  const row = await db.prepare('SELECT id FROM contracts WHERE id = ?').get(contractId);
  if (!row) throw err('NOT_FOUND', '合同不存在');
}

function optionalText(value, max) {
  const s = String(value === undefined || value === null ? '' : value).trim().slice(0, max);
  return s || null;
}

function normalizeFlag(value) {
  if (value === undefined || value === null || value === '') return 0;
  if (value === 0 || value === '0' || value === false) return 0;
  if (value === 1 || value === '1' || value === true) return 1;
  throw err('VALIDATION_ERROR', 'handedToFinance 须为 0 或 1');
}

function expectedVersion(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw err('VALIDATION_ERROR', 'expectedVersion 须为不小于 1 的整数');
  }
  return n;
}

/** 开票记录归一化：invoice_date 为日历日、金额 DECIMAL(14,2) > 0、不要求发票附件。 */
export function normalizeInvoice(body) {
  const b = body || {};
  return {
    invoiceDate: normalizeDate(b.invoiceDate, '开票日期'),
    amount: normalizeAmount(b.amount),
    remark: optionalText(b.remark, 65535),
  };
}

/**
 * 收付款记录归一化：公文编号手填、单位不预填、方向可空、日期参与排序、记账标记可改回。
 * 注：冻结 DDL 中 doc_no / payee_party 为 NOT NULL，空串按空值落库（不写 NULL 以免违反约束）。
 */
export function normalizePayment(body) {
  const b = body || {};
  const direction = optionalText(b.direction, 10);
  if (direction !== null && !['收款', '付款'].includes(direction)) {
    throw err('VALIDATION_ERROR', 'direction 只能为「收款」「付款」或留空');
  }
  return {
    docNo: optionalText(b.docNo, 100) || '',
    amount: normalizeAmount(b.amount),
    payeeParty: optionalText(b.payeeParty, 200) || '',
    direction,
    paymentDate: normalizeDate(b.paymentDate, '收付款日期'),
    handedToFinance: normalizeFlag(b.handedToFinance),
    remark: optionalText(b.remark, 65535),
  };
}

function normalize(kind, body) {
  return kind === 'invoice' ? normalizeInvoice(body) : normalizePayment(body);
}

/** 开票记录列表（VIEW），invoice_date DESC, id DESC。 */
export async function listInvoices(contractId) {
  const id = parseId(contractId, '合同 id');
  await assertContract(id);
  return db.prepare(LIST_SQL.invoice).all(id);
}

/** 收付款记录列表（VIEW），可选 direction 标签筛选，payment_date DESC, id DESC。 */
export async function listPayments(contractId, raw = {}) {
  const id = parseId(contractId, '合同 id');
  await assertContract(id);
  const direction = optionalText(raw && raw.direction, 10);
  if (direction !== null && !['收款', '付款'].includes(direction)) {
    throw err('VALIDATION_ERROR', 'direction 筛选值非法');
  }
  return db.prepare(LIST_SQL.payment).all(id, direction, direction);
}

const createTx = {
  invoice: db.transaction(async (contractId, values, actorId) => {
    const at = nowStr();
    const info = await db.prepare(INSERT_SQL.invoice)
      .run(contractId, values.invoiceDate, values.amount, values.remark, actorId, at);
    await log({
      contractId, action: SPECS.invoice.create, targetType: 'invoice',
      targetId: info.lastInsertRowid, actorId, detail: { after: values },
    });
    return { id: info.lastInsertRowid, version: 1 };
  }),
  payment: db.transaction(async (contractId, values, actorId) => {
    const at = nowStr();
    const info = await db.prepare(INSERT_SQL.payment).run(
      contractId, values.docNo, values.amount, values.payeeParty, values.direction,
      values.paymentDate, values.handedToFinance,
      values.handedToFinance ? at : null, values.handedToFinance ? actorId : null,
      values.remark, actorId, at,
    );
    await log({
      contractId, action: SPECS.payment.create, targetType: 'payment',
      targetId: info.lastInsertRowid, actorId, detail: { after: values },
    });
    if (values.handedToFinance) {
      await log({
        contractId, action: ACTION.PAYMENT_FINANCE_FLAG, targetType: 'payment',
        targetId: info.lastInsertRowid, actorId,
        detail: { before: 0, after: 1, at, actorId },
      });
    }
    return { id: info.lastInsertRowid, version: 1 };
  }),
};

/** 新建记录（FINANCE）。 */
export async function createRecord(kind, contractId, body, actorId) {
  const spec = SPECS[kind];
  if (!spec) throw err('VALIDATION_ERROR', '记录类型非法');
  const id = parseId(contractId, '合同 id');
  await assertContract(id);
  return createTx[kind](id, normalize(kind, body), actorId);
}

const updateTx = {
  invoice: db.transaction(async (contractId, recordId, values, ev, actorId) => {
    const r = await db.prepare(UPDATE_SQL.invoice).run(
      values.invoiceDate, values.amount, values.remark, actorId, nowStr(),
      recordId, contractId, ev,
    );
    if (r.changes === 0) throw err('STATE_CONFLICT', '记录已被他人修改，请刷新后重试');
    await log({
      contractId, action: SPECS.invoice.update, targetType: 'invoice', targetId: recordId,
      actorId, detail: { expectedVersion: ev, after: values },
    });
    return { ok: true, version: ev + 1, financeFlagChanged: false };
  }),
  payment: db.transaction(async (contractId, recordId, values, ev, actorId, existing) => {
    const before = Number(existing.handed_to_finance) || 0;
    const changed = before !== values.handedToFinance;
    const at = nowStr();
    const r = await db.prepare(UPDATE_SQL.payment).run(
      values.docNo, values.amount, values.payeeParty, values.direction, values.paymentDate,
      values.handedToFinance,
      changed ? at : existing.finance_handed_at,
      changed ? actorId : existing.finance_handed_by,
      values.remark, actorId, at, recordId, contractId, ev,
    );
    if (r.changes === 0) throw err('STATE_CONFLICT', '记录已被他人修改，请刷新后重试');
    await log({
      contractId, action: SPECS.payment.update, targetType: 'payment', targetId: recordId,
      actorId, detail: { expectedVersion: ev, after: values },
    });
    if (changed) {
      await log({
        contractId, action: ACTION.PAYMENT_FINANCE_FLAG, targetType: 'payment',
        targetId: recordId, actorId,
        detail: { before, after: values.handedToFinance, at, actorId },
      });
    }
    return { ok: true, version: ev + 1, financeFlagChanged: changed };
  }),
};

/** 编辑记录（FINANCE）：version 条件更新为 CAS 令牌，命中 0 行 → 409。 */
export async function updateRecord(kind, contractId, recordId, body, actorId) {
  const spec = SPECS[kind];
  if (!spec) throw err('VALIDATION_ERROR', '记录类型非法');
  const id = parseId(contractId, '合同 id');
  const rid = parseId(recordId, '记录 id');
  await assertContract(id);
  const existing = await db.prepare(
    `SELECT * FROM ${spec.table} WHERE id = ? AND contract_id = ?`,
  ).get(rid, id);
  if (!existing) throw err('NOT_FOUND', '记录不存在');
  const ev = expectedVersion((body || {}).expectedVersion);
  const values = normalize(kind, body);
  if (kind === 'payment') return updateTx.payment(id, rid, values, ev, actorId, existing);
  return updateTx.invoice(id, rid, values, ev, actorId);
}

const deleteTx = Object.fromEntries(['invoice', 'payment'].map(kind => [kind,
  db.transaction(async (contractId, recordId, actorId) => {
    const spec = SPECS[kind];
    const rec = await db.prepare(
      `SELECT id FROM ${spec.table} WHERE id = ? AND contract_id = ?`,
    ).get(recordId, contractId);
    if (!rec) throw err('NOT_FOUND', '记录不存在');
    const at = nowStr();
    // 同一事务：软删关联附件（不物理删行，Q-02 悬挂引用仅作审计）→ 删记录 → 日志。
    const count = await softDeleteByRef(contractId, spec.category, spec.refKey, recordId, at, actorId);
    await db.prepare(`DELETE FROM ${spec.table} WHERE id = ? AND contract_id = ?`)
      .run(recordId, contractId);
    await log({
      contractId, action: spec.remove, targetType: spec.targetType, targetId: recordId,
      actorId, detail: { recordId, softDeletedAttachments: count },
    });
    return { ok: true, softDeletedAttachments: count };
  })]));

/** 删除记录（FINANCE）：事务内联动附件软删 + 留痕。 */
export async function deleteRecord(kind, contractId, recordId, actorId) {
  const spec = SPECS[kind];
  if (!spec) throw err('VALIDATION_ERROR', '记录类型非法');
  const id = parseId(contractId, '合同 id');
  const rid = parseId(recordId, '记录 id');
  await assertContract(id);
  return deleteTx[kind](id, rid, actorId);
}
