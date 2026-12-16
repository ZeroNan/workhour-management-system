// /api/contracts 路由装配：权限（§4.1）+ 主数据/列表/汇总/导出/日志（§4.2）
// + 附件（§4.3）+ 开票/收付款记录（§4.4）。
// 所有 async handler 用 wrap()；操作人一律取 req.user.id，忽略 body 声明。
// 挂载点见 server.js：位于 /api 404 兜底与 express.static 之前。
import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { requireContractPerm, requireContractAdmin } from '../middleware/contractPerm.js';
import { err, wrap } from '../utils/http.js';
import { effectivePerms, grant, listPermissions } from '../services/contractPermissionService.js';
import {
  create, exportAll, getById, listPaged, remove, summary, update,
} from '../services/contractService.js';
import { listByContract } from '../services/contractAuditService.js';
import {
  downloadAttachment, listAttachments, softDelete, uploadMany,
} from '../services/contractAttachmentService.js';
import {
  createRecord, deleteRecord, listInvoices, listPayments, updateRecord,
} from '../services/contractRecordService.js';
import { parseUpload, requireUploadPerm } from '../middleware/upload.js';

const router = Router();
router.use(requireAuth);

/** 路径参数 id 统一校验，避免 NaN 落到 SQL。 */
function pathId(value, label = '合同 id') {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw err('VALIDATION_ERROR', `${label}非法`);
  return id;
}

/* ==================== §4.1 权限 ==================== */

/** GET /api/contracts/permissions/me —— 零缓存实时读，前端仅用于渲染。 */
router.get('/permissions/me', wrap(async (req, res) => {
  res.json(await effectivePerms(req.user));
}));

/** GET /api/contracts/permissions —— admin：账号候选 + 原始位 + 有效位。 */
router.get('/permissions', requireContractAdmin, wrap(async (_req, res) => {
  res.json(await listPermissions());
}));

/** PUT /api/contracts/permissions/:userId —— admin：设置四开关并留痕。 */
router.put('/permissions/:userId', requireContractAdmin, wrap(async (req, res) => {
  const userId = pathId(req.params.userId, '用户 id');
  res.json(await grant(userId, req.body || {}, req.user.id));
}));

/* ==================== §4.2 合同主数据 / 列表 / 汇总 / 导出 / 日志 ==================== */

/** GET /api/contracts/export —— 与列表同筛选、不带分页（必须在 /:id 之前注册）。 */
router.get('/export', requireContractPerm('VIEW'), wrap(async (req, res) => {
  res.json(await exportAll(req.query || {}));
}));

/** GET /api/contracts —— 服务端分页列表。 */
router.get('/', requireContractPerm('VIEW'), wrap(async (req, res) => {
  res.json(await listPaged(req.query || {}));
}));

/** POST /api/contracts —— 新建（EDIT）。 */
router.post('/', requireContractPerm('EDIT'), wrap(async (req, res) => {
  const result = await create(req.body || {}, req.user.id);
  res.status(201).json(result);
}));

/** GET /api/contracts/:id/summary —— SQL 侧汇总。 */
router.get('/:id/summary', requireContractPerm('VIEW'), wrap(async (req, res) => {
  res.json(await summary(pathId(req.params.id)));
}));

/** GET /api/contracts/:id/audit-log —— VIEW，该合同全部日志，支持 page/pageSize（Q-05）。 */
router.get('/:id/audit-log', requireContractPerm('VIEW'), wrap(async (req, res) => {
  const id = pathId(req.params.id);
  await getById(id); // 合同不存在 → 404，不泄露日志
  res.json(await listByContract(id, req.query || {}));
}));

/** GET /api/contracts/:id —— 详情（含 expectedVersion）。 */
router.get('/:id', requireContractPerm('VIEW'), wrap(async (req, res) => {
  res.json(await getById(pathId(req.params.id)));
}));

/** PUT /api/contracts/:id —— 编辑（EDIT），version CAS。 */
router.put('/:id', requireContractPerm('EDIT'), wrap(async (req, res) => {
  const body = req.body || {};
  res.json(await update(pathId(req.params.id), body, body.expectedVersion, req.user.id));
}));

/** DELETE /api/contracts/:id —— 删除（EDIT），有关联数据先 REFERENCED。 */
router.delete('/:id', requireContractPerm('EDIT'), wrap(async (req, res) => {
  res.json(await remove(pathId(req.params.id), req.user.id));
}));

/* ==================== §4.3 附件段（multipart 上传 / 鉴权下载 / 软删除） ==================== */

/** GET /:id/attachments —— VIEW，有效附件列表，可选 category 过滤。 */
router.get('/:id/attachments', requireContractPerm('VIEW'), wrap(async (req, res) => {
  res.json(await listAttachments(pathId(req.params.id), req.query && req.query.category));
}));

/** POST /:id/attachments —— 权限先行（UPLOAD[+FINANCE]）→ multer → 补偿式入库。 */
router.post('/:id/attachments', requireUploadPerm, parseUpload, wrap(async (req, res) => {
  const fields = {
    category: req.body && req.body.category,
    invoiceId: req.body && req.body.invoiceId,
    paymentId: req.body && req.body.paymentId,
  };
  const items = await uploadMany(
    pathId(req.params.id), req.files || [], fields, req.user.id, req.contractPerm || {},
  );
  res.status(201).json(items);
}));

/** GET /:id/attachments/:aid —— VIEW，四重校验 + RFC 5987 + nosniff，PDF 默认 inline。 */
router.get('/:id/attachments/:aid', requireContractPerm('VIEW'), wrap(async (req, res) => {
  const file = await downloadAttachment(
    pathId(req.params.id), pathId(req.params.aid, '附件 id'),
    req.query && req.query.download === '1',
  );
  res.set({
    'Content-Type': file.contentType,
    'Content-Disposition': file.contentDisposition,
    'X-Content-Type-Options': 'nosniff',
  });
  await new Promise((resolve, reject) => {
    res.sendFile(file.absPath, (e) => (e ? reject(e) : resolve()));
  });
}));

/** DELETE /:id/attachments/:aid —— UPLOAD，软删除 + 日志。 */
router.delete('/:id/attachments/:aid', requireContractPerm('UPLOAD'), wrap(async (req, res) => {
  res.json(await softDelete(pathId(req.params.id), pathId(req.params.aid, '附件 id'), req.user.id));
}));

/* ==================== §4.4 开票 / 收付款记录段 ==================== */

/** GET /:id/invoices —— VIEW。 */
router.get('/:id/invoices', requireContractPerm('VIEW'), wrap(async (req, res) => {
  res.json(await listInvoices(pathId(req.params.id)));
}));

/** POST /:id/invoices —— FINANCE，不要求发票附件。 */
router.post('/:id/invoices', requireContractPerm('FINANCE'), wrap(async (req, res) => {
  res.status(201).json(await createRecord('invoice', pathId(req.params.id), req.body || {}, req.user.id));
}));

/** PUT /:id/invoices/:iid —— FINANCE，version CAS。 */
router.put('/:id/invoices/:iid', requireContractPerm('FINANCE'), wrap(async (req, res) => {
  res.json(await updateRecord(
    'invoice', pathId(req.params.id), pathId(req.params.iid, '开票记录 id'), req.body || {}, req.user.id,
  ));
}));

/** DELETE /:id/invoices/:iid —— FINANCE，事务内联动软删附件 + 日志。 */
router.delete('/:id/invoices/:iid', requireContractPerm('FINANCE'), wrap(async (req, res) => {
  res.json(await deleteRecord(
    'invoice', pathId(req.params.id), pathId(req.params.iid, '开票记录 id'), req.user.id,
  ));
}));

/** GET /:id/payments —— VIEW，可选 direction 标签筛选。 */
router.get('/:id/payments', requireContractPerm('VIEW'), wrap(async (req, res) => {
  res.json(await listPayments(pathId(req.params.id), req.query || {}));
}));

/** POST /:id/payments —— FINANCE。 */
router.post('/:id/payments', requireContractPerm('FINANCE'), wrap(async (req, res) => {
  res.status(201).json(await createRecord('payment', pathId(req.params.id), req.body || {}, req.user.id));
}));

/** PUT /:id/payments/:pid —— FINANCE，记账标记变化额外留痕。 */
router.put('/:id/payments/:pid', requireContractPerm('FINANCE'), wrap(async (req, res) => {
  res.json(await updateRecord(
    'payment', pathId(req.params.id), pathId(req.params.pid, '收付款记录 id'), req.body || {}, req.user.id,
  ));
}));

/** DELETE /:id/payments/:pid —— FINANCE，事务内联动软删附件 + 日志。 */
router.delete('/:id/payments/:pid', requireContractPerm('FINANCE'), wrap(async (req, res) => {
  res.json(await deleteRecord(
    'payment', pathId(req.params.id), pathId(req.params.pid, '收付款记录 id'), req.user.id,
  ));
}));

export default router;
