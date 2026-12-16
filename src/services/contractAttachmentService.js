// 合同附件：列表、上传一致性编排（临时区 → 校验 → 归位 → 事务入库 + 补偿）、
// category 与记录归属一致性、鉴权下载取路径、软删除、记录删除联动软删。
// K-02 文件 IO 在事务外；K-10 附件行永不物理删除、软删文件仍在磁盘与备份。
import path from 'node:path';
import { mkdir, rename, stat, unlink } from 'node:fs/promises';
import db from '../db.js';
import { err } from '../utils/http.js';
import { nowStr } from '../utils/date.js';
import { log, ACTION } from './contractAuditService.js';
import {
  CATEGORIES, MAX_FILES, MAX_FILE_BYTES, absFromRelPath, cleanOriginalName,
  downloadHeaders, isDangerousFile, isKnownCategory, makeRelPath, randomStoredName,
  requiresFinance, safeMime, sha256File,
} from '../utils/contractFile.js';

function parseId(value, label = '合同 id') {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw err('VALIDATION_ERROR', `${label}非法`);
  return id;
}

async function assertContract(contractId) {
  const row = await db.prepare('SELECT id FROM contracts WHERE id = ?').get(contractId);
  if (!row) throw err('NOT_FOUND', '合同不存在');
}

/** 有效附件列表（默认排除软删行），可按 category 过滤。 */
export async function listAttachments(contractId, category) {
  const id = parseId(contractId);
  await assertContract(id);
  const params = [id];
  let extra = '';
  if (category !== undefined && category !== null && String(category).trim() !== '') {
    if (!isKnownCategory(String(category).trim())) throw err('VALIDATION_ERROR', '附件类别非法');
    extra = ' AND category = ?';
    params.push(String(category).trim());
  }
  return db.prepare(`
    SELECT id, contract_id AS contractId, category, invoice_id AS invoiceId, payment_id AS paymentId,
           original_name AS originalName, stored_name AS storedName, rel_path AS relPath,
           mime, size_bytes AS sizeBytes, sha256, uploaded_by AS uploadedBy,
           uploaded_at AS uploadedAt, deleted_at AS deletedAt
    FROM contract_attachments
    WHERE contract_id = ? AND deleted_at IS NULL${extra}
    ORDER BY uploaded_at DESC, id DESC`).all(...params);
}

/**
 * 校验 category 与 invoiceId / paymentId 一致性，以及记录是否属于该合同。
 * @returns {Promise<{category: string, invoiceId: number|null, paymentId: number|null}>}
 */
export async function resolveUploadContext(contractId, fields) {
  const id = parseId(contractId);
  await assertContract(id);
  const f = fields || {};
  const category = String(f.category === undefined || f.category === null ? '' : f.category).trim();
  if (!isKnownCategory(category)) throw err('INVALID_ATTACHMENT', '附件类别非法');
  const invoiceId = f.invoiceId === undefined || f.invoiceId === null || f.invoiceId === ''
    ? null : Number(f.invoiceId);
  const paymentId = f.paymentId === undefined || f.paymentId === null || f.paymentId === ''
    ? null : Number(f.paymentId);
  const refKey = CATEGORIES[category].refKey;
  if (!refKey) {
    if (invoiceId !== null || paymentId !== null) {
      throw err('INVALID_ATTACHMENT', '合同类附件不得关联开票/收付款记录');
    }
    return { category, invoiceId: null, paymentId: null };
  }
  const validId = (v) => Number.isInteger(v) && v > 0;
  if (refKey === 'invoiceId') {
    if (!validId(invoiceId) || paymentId !== null) {
      throw err('INVALID_ATTACHMENT', '发票附件必须且只能关联本合同的开票记录');
    }
    const rec = await db.prepare(
      'SELECT id FROM contract_invoices WHERE id = ? AND contract_id = ?',
    ).get(invoiceId, id);
    if (!rec) throw err('INVALID_ATTACHMENT', '开票记录不属该合同');
    return { category, invoiceId, paymentId: null };
  }
  if (!validId(paymentId) || invoiceId !== null) {
    throw err('INVALID_ATTACHMENT', '收付款凭证必须且只能关联本合同的收付款记录');
  }
  const rec = await db.prepare(
    'SELECT id FROM contract_payments WHERE id = ? AND contract_id = ?',
  ).get(paymentId, id);
  if (!rec) throw err('INVALID_ATTACHMENT', '收付款记录不属该合同');
  return { category, invoiceId: null, paymentId };
}

/** 补偿：删除本次已归位文件 + 清理临时区残留（幂等，忽略不存在）。 */
async function cleanup(placed, files) {
  for (const p of placed) await unlink(p.abs).catch(() => {});
  for (const f of files) {
    if (f && f.path) await unlink(f.path).catch(() => {});
  }
}

/**
 * 批量上传编排。任一校验/IO/入库失败均补偿删除已归位文件并清临时区，不留孤儿。
 * @param {number} contractId
 * @param {Array<{path:string, filename:string, originalname:string, mimetype:string, size:number}>} files
 * @param {{category?:string, invoiceId?:*, paymentId?:*}} fields
 * @param {number} actorId 取 req.user.id
 * @param {{finance?:number}} [perms] 已由权限中间件附加的有效位（FINANCE 类别二次复核）
 */
export async function uploadMany(contractId, files, fields, actorId, perms = {}) {
  const id = parseId(contractId);
  const list = Array.isArray(files) ? files : [];
  const placed = [];
  try {
    const ctx = await resolveUploadContext(id, fields);
    // 与 query 中的 category 不一致时也在此拦下，防止绕过 FINANCE 前置判定。
    if (requiresFinance(ctx.category) && !(perms && perms.finance)) {
      throw err('FORBIDDEN', '无权上传该类别附件');
    }
    if (!list.length) throw err('INVALID_ATTACHMENT', '未选择文件');
    if (list.length > MAX_FILES) {
      throw err('PAYLOAD_TOO_LARGE', `单次上传不得超过 ${MAX_FILES} 个文件`);
    }
    for (const f of list) {
      if (!f || !f.path || !f.filename) throw err('INVALID_ATTACHMENT', '上传文件缺失');
      const size = Number(f.size);
      if (!Number.isFinite(size) || size <= 0) throw err('INVALID_ATTACHMENT', '空文件不可上传');
      if (size > MAX_FILE_BYTES) throw err('FILE_TOO_LARGE', '单文件不得超过 20MB');
      if (isDangerousFile(f.originalname, f.mimetype)) {
        throw err('INVALID_ATTACHMENT', '文件类型存在安全风险，已拒绝上传');
      }
    }
    const prepared = [];
    for (const f of list) {
      const storedName = randomStoredName();
      const relPath = makeRelPath(id, storedName);
      const abs = absFromRelPath(relPath);
      const sha256 = await sha256File(f.path);
      await mkdir(path.dirname(abs), { recursive: true });
      await rename(f.path, abs);
      placed.push({ abs, relPath });
      prepared.push({
        originalName: cleanOriginalName(f.originalname),
        storedName, relPath, mime: safeMime(f.mimetype),
        sizeBytes: Number(f.size), sha256,
      });
    }
    // 事务只包数据库操作；文件 IO 已在事务外完成。
    const insertTx = db.transaction(async () => {
      const out = [];
      const at = nowStr();
      for (const m of prepared) {
        const info = await db.prepare(`
          INSERT INTO contract_attachments
            (contract_id, category, invoice_id, payment_id, original_name, stored_name,
             rel_path, mime, size_bytes, sha256, uploaded_by, uploaded_at, deleted_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(
          id, ctx.category, ctx.invoiceId, ctx.paymentId, m.originalName, m.storedName,
          m.relPath, m.mime, m.sizeBytes, m.sha256, actorId, at,
        );
        await log({
          contractId: id, action: ACTION.ATTACHMENT_UPLOAD, targetType: 'attachment',
          targetId: info.lastInsertRowid, actorId,
          detail: {
            category: ctx.category, originalName: m.originalName, sizeBytes: m.sizeBytes,
            invoiceId: ctx.invoiceId, paymentId: ctx.paymentId,
          },
        });
        out.push({
          id: info.lastInsertRowid, contractId: id, category: ctx.category,
          invoiceId: ctx.invoiceId, paymentId: ctx.paymentId,
          originalName: m.originalName, storedName: m.storedName, relPath: m.relPath,
          mime: m.mime, sizeBytes: m.sizeBytes, sha256: m.sha256,
          uploadedBy: actorId, uploadedAt: at,
        });
      }
      return out;
    });
    return await insertTx();
  } catch (e) {
    await cleanup(placed, list);
    throw e;
  }
}

/**
 * 鉴权下载取路径：id + contract_id 一致 + deleted_at 为空，绝不泄露存在性。
 * @returns {Promise<{absPath:string, relPath:string, inline:boolean, contentType:string, contentDisposition:string}>}
 */
export async function downloadAttachment(contractId, aid, forceDownload = false) {
  const id = parseId(contractId);
  const attachmentId = parseId(aid, '附件 id');
  const row = await db.prepare(`
    SELECT id, contract_id AS contractId, original_name AS originalName,
           stored_name AS storedName, rel_path AS relPath, mime, deleted_at AS deletedAt
    FROM contract_attachments
    WHERE id = ? AND contract_id = ? AND deleted_at IS NULL`).get(attachmentId, id);
  if (!row) throw err('NOT_FOUND', '附件不存在');
  let absPath;
  try {
    absPath = absFromRelPath(row.relPath);
    await stat(absPath);
  } catch (_e) {
    throw err('NOT_FOUND', '附件不存在');
  }
  return {
    absPath, relPath: row.relPath,
    ...downloadHeaders(row.mime, row.originalName, forceDownload),
  };
}

/** 软删除（UPLOAD）：附件行永不物理删除，文件仍在磁盘与备份。 */
export async function softDelete(contractId, aid, actorId) {
  const id = parseId(contractId);
  const attachmentId = parseId(aid, '附件 id');
  const result = await db.prepare(`
    UPDATE contract_attachments SET deleted_at = ?
    WHERE id = ? AND contract_id = ? AND deleted_at IS NULL`).run(nowStr(), attachmentId, id);
  if (result.changes === 0) throw err('NOT_FOUND', '附件不存在');
  await log({
    contractId: id, action: ACTION.ATTACHMENT_DELETE, targetType: 'attachment',
    targetId: attachmentId, actorId, detail: { attachmentId },
  });
  return { ok: true };
}

/**
 * 记录删除联动软删（供 contractRecordService 在同一事务内调用）。
 * 只接受白名单列名拼接，无客户端 SQL 注入面。
 */
export async function softDeleteByRef(contractId, category, refKey, refId, at, actorId) {
  const column = refKey === 'invoiceId' ? 'invoice_id'
    : refKey === 'paymentId' ? 'payment_id' : null;
  if (!column || !isKnownCategory(category)) throw err('VALIDATION_ERROR', '联动软删参数非法');
  const where = `contract_id = ? AND category = ? AND ${column} = ? AND deleted_at IS NULL`;
  const ids = await db.prepare(`SELECT id FROM contract_attachments WHERE ${where}`)
    .all(contractId, category, refId);
  const result = await db.prepare(`UPDATE contract_attachments SET deleted_at = ? WHERE ${where}`)
    .run(at, contractId, category, refId);
  const count = Number(result.changes || ids.length);
  if (count > 0) {
    await log({
      contractId, action: ACTION.ATTACHMENT_LINKED_DELETE, targetType: 'attachment',
      targetId: null, actorId, detail: { category, refKey, refId, count },
    });
  }
  return count;
}
