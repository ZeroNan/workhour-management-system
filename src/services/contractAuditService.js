// 合同模块操作日志：统一 action 字典、写入与按合同分页查询。
// K-12：action 采用 <target>.<verb>；授权变更 contract_id 为 NULL；detail 为 JSON 字符串，
//       不含文件内容与凭据；contract_audit_log.contract_id 不设 FK，合同删除后日志留存。
import db from '../db.js';
import { err } from '../utils/http.js';
import { nowStr } from '../utils/date.js';

/** 统一动作字典（后续批次扩展记录/附件动作时只在此追加）。 */
export const ACTION = Object.freeze({
  CONTRACT_CREATE: 'contract.create',
  CONTRACT_UPDATE: 'contract.update',
  CONTRACT_DELETE: 'contract.delete',
  PERMISSION_GRANT: 'permission.grant',
  INVOICE_CREATE: 'invoice.create',
  INVOICE_UPDATE: 'invoice.update',
  INVOICE_DELETE: 'invoice.delete',
  PAYMENT_CREATE: 'payment.create',
  PAYMENT_UPDATE: 'payment.update',
  PAYMENT_DELETE: 'payment.delete',
  PAYMENT_FINANCE_FLAG: 'payment.finance_flag',
  ATTACHMENT_UPLOAD: 'attachment.upload',
  ATTACHMENT_DELETE: 'attachment.delete',
  // T04：删除开票/收付款记录时同事务联动软删附件，独立留痕（AC-09）。
  ATTACHMENT_LINKED_DELETE: 'attachment.linked_delete',
});

const ACTION_SET = new Set(Object.values(ACTION));
const TARGET_TYPES = new Set(['contract', 'attachment', 'invoice', 'payment', 'permission']);

/**
 * 合同模块共用分页参数解析（列表 / 导出 / 日志）。
 * page 默认 1、pageSize 默认 20、上限 100；非法值统一 400 VALIDATION_ERROR。
 * @param {object} raw req.query 或等价对象
 * @param {{defaultPageSize?: number, maxPageSize?: number}} [options]
 * @returns {{page: number, pageSize: number}}
 */
export function parsePaging(raw, options = {}) {
  const defaultPageSize = options.defaultPageSize === undefined ? 20 : options.defaultPageSize;
  const maxPageSize = options.maxPageSize === undefined ? 100 : options.maxPageSize;
  const src = raw || {};
  const page = src.page === undefined || src.page === null || src.page === '' ? 1 : Number(src.page);
  const pageSize = src.pageSize === undefined || src.pageSize === null || src.pageSize === ''
    ? defaultPageSize : Number(src.pageSize);
  if (!Number.isInteger(page) || page < 1) {
    throw err('VALIDATION_ERROR', '页码须为不小于 1 的整数');
  }
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > maxPageSize) {
    throw err('VALIDATION_ERROR', `每页条数须为 1 到 ${maxPageSize} 的整数`);
  }
  return { page, pageSize };
}

/**
 * 写一条操作日志。调用方需在 db.transaction 内调用时，本函数直接复用同一连接。
 * @param {{contractId?: number|null, action: string, targetType: string,
 *          targetId?: number|null, actorId: number, detail?: unknown}} entry
 * @returns {Promise<{id: number, actorAt: string}>}
 */
export async function log(entry) {
  const {
    contractId = null, action, targetType, targetId = null, actorId, detail = null,
  } = entry || {};
  if (!ACTION_SET.has(action)) throw err('VALIDATION_ERROR', '未注册的日志动作');
  if (!TARGET_TYPES.has(targetType)) throw err('VALIDATION_ERROR', '未注册的日志目标类型');
  if (!Number.isInteger(actorId) || actorId <= 0) throw err('VALIDATION_ERROR', '操作人无效');
  const actorAt = nowStr();
  const info = await db.prepare(`
    INSERT INTO contract_audit_log
      (contract_id, action, target_type, target_id, actor_id, actor_at, detail)
    VALUES (?,?,?,?,?,?,?)`).run(
    contractId, action, targetType, targetId, actorId, actorAt, serializeDetail(detail),
  );
  return { id: info.lastInsertRowid, actorAt };
}

/** detail 统一序列化为 JSON 字符串；已是字符串则原样保留（不含文件内容与凭据）。 */
function serializeDetail(detail) {
  if (detail === null || detail === undefined) return null;
  if (typeof detail === 'string') return detail;
  try {
    return JSON.stringify(detail);
  } catch (_e) {
    return null;
  }
}

/**
 * 按合同查询全部日志（VIEW 口径，无行级隔离），倒序并支持分页参数。
 * Q-05：归 VIEW，返回该合同全部日志；需分页参数 page / pageSize。
 * @param {number} contractId
 * @param {object} [raw] 分页参数
 * @returns {Promise<{items: object[], page: number, pageSize: number, total: number}>}
 */
export async function listByContract(contractId, raw = {}) {
  const id = Number(contractId);
  if (!Number.isInteger(id) || id <= 0) throw err('VALIDATION_ERROR', '合同 id 非法');
  const { page, pageSize } = parsePaging(raw);
  const count = await db.prepare(
    'SELECT COUNT(*) AS total FROM contract_audit_log WHERE contract_id = ?',
  ).get(id);
  const items = await db.prepare(`
    SELECT l.id, l.contract_id AS contractId, l.action, l.target_type AS targetType,
           l.target_id AS targetId, l.actor_id AS actorId, u.name AS actorName,
           l.actor_at AS actorAt, l.detail
    FROM contract_audit_log l
    LEFT JOIN users u ON u.id = l.actor_id
    WHERE l.contract_id = ?
    ORDER BY l.actor_at DESC, l.id DESC
    LIMIT ? OFFSET ?`).all(id, pageSize, (page - 1) * pageSize);
  return { items, page, pageSize, total: Number((count && count.total) || 0) };
}
