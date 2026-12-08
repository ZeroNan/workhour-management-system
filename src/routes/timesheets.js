// 工时路由：CRUD / 提交 / 日汇总 / 月度视图 / 全部工时 / 清空演示工时（P1-5）
// 注意：MySQL 版所有 db 调用返回 Promise，handler 一律 async + wrap() 包装传导错误。
import { Router } from 'express';
import db from '../db.js';
import { err, wrap } from '../utils/http.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { isValidMonthStr, serverToday } from '../utils/date.js';
import * as svc from '../services/timesheetService.js';
import { buildWorkTypeFilter } from '../services/workTypeService.js';

const router = Router();

function serialize(t) {
  return {
    id: t.id, userId: t.user_id, userName: t.user_name, deptId: t.dept_id, deptName: t.dept_name,
    projectId: t.project_id, projectName: t.project_name,
    date: t.date, hours: t.hours, content: t.content, status: t.status,
    submitTime: t.submit_time, auditTime: t.audit_time, auditComment: t.audit_comment,
    anomaly: t.date > serverToday(), // 历史脏数据标记（>服务器今天的记录）
    // 类型：查询侧统一 LEFT JOIN work_types wt 取两列；空 / 悬空引用显示「未分类」。
    workTypeId: t.work_type_id == null ? null : t.work_type_id,
    workTypeName: t.work_type_name || '未分类',
    workTypeDisabled: t.work_type_enabled === 0,
  };
}

// 变更类接口（create/update/submit/withdraw/approve/reject）的响应同样走 serialize：
// 统一 camelCase 契约，并不再把 user_id/dept_id/owner_id 等内部字段泄漏给前端。
const serializeResult = (r) => (r && r.record ? { ...r, record: serialize(r.record) } : r);

/**
 * 把 buildWorkTypeFilter 的 ' AND ...' 片段并入 conds / params。
 * conds 用 ' AND ' 连接，故需去掉片段首部的 AND；参数追加在既有条件参数之后，
 * LIMIT / OFFSET 的参数仍由调用方最后追加，保证占位符顺序一致。
 * @param {{sql:string,params:number[]}} typeFilter
 * @param {string[]} conds
 * @param {unknown[]} params
 */
function applyTypeFilter(typeFilter, conds, params) {
  if (typeFilter.sql) conds.push(typeFilter.sql.replace(/^\s*AND\s+/i, ''));
  params.push(...typeFilter.params);
}

// 25. 月度视图（放在参数路由前，避免 :id 吞掉）
router.get('/monthly', requireAuth, wrap(async (req, res) => {
  const month = String(req.query.month || '');
  if (!isValidMonthStr(month)) throw err('VALIDATION_ERROR', 'month 格式应为 YYYY-MM');
  const today = serverToday();
  const rows = await db.prepare(`
    SELECT t.*, p.name AS project_name, wt.name AS work_type_name, wt.enabled AS work_type_enabled
    FROM timesheets t
    JOIN projects p ON p.id = t.project_id
    LEFT JOIN work_types wt ON wt.id = t.work_type_id
    WHERE t.user_id = ? AND t.date LIKE ? ORDER BY t.date, t.id`).all(req.user.id, `${month}-%`);
  const projectIds = [];
  const projects = [];
  // 我所在的项目 ∪ 有记录的项目
  (await db.prepare(`
    SELECT p.id, p.name FROM projects p
    JOIN project_members pm ON pm.project_id = p.id
    WHERE pm.user_id = ? ORDER BY p.id`).all(req.user.id))
    .forEach(p => { if (!projectIds.includes(p.id)) { projectIds.push(p.id); projects.push(p); } });
  rows.forEach(r => {
    if (!projectIds.includes(r.project_id)) {
      projectIds.push(r.project_id);
      projects.push({ id: r.project_id, name: r.project_name });
    }
  });
  res.json({
    month, today, projects,
    records: rows.map(t => serialize(t)),
  });
}));

// 19. 全部工时（admin）
router.get('/all', requireRole('admin'), wrap(async (req, res) => {
  const { deptId, projectId, userId, from, to, status } = req.query;
  const conds = [];
  const params = [];
  if (deptId) { conds.push('t.dept_id = ?'); params.push(Number(deptId)); }
  if (projectId) { conds.push('t.project_id = ?'); params.push(Number(projectId)); }
  if (userId) { conds.push('t.user_id = ?'); params.push(Number(userId)); }
  if (from) { conds.push('t.date >= ?'); params.push(from); }
  if (to) { conds.push('t.date <= ?'); params.push(to); }
  if (status) { conds.push('t.status = ?'); params.push(status); }
  // 类型筛选：默认「全部」时返回空片段，不追加任何类型 WHERE（WT-19 底线）。
  applyTypeFilter(await buildWorkTypeFilter(req.query.workType), conds, params);
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = await db.prepare(`
    SELECT t.*, u.name AS user_name, d.name AS dept_name, p.name AS project_name,
      wt.name AS work_type_name, wt.enabled AS work_type_enabled
    FROM timesheets t
    JOIN users u ON u.id = t.user_id
    LEFT JOIN departments d ON d.id = t.dept_id
    JOIN projects p ON p.id = t.project_id
    LEFT JOIN work_types wt ON wt.id = t.work_type_id ${where}
    ORDER BY t.date DESC, t.id DESC`).all(...params);
  res.json(rows.map(serialize));
}));

// 20. 日汇总
// editable 语义：该用户该日能否「新增 / 移入」工时。受全局 daylock 开关条件化：
// ON（默认）时沿用 dayEditable 判定；OFF 时对已全部审核通过的日期仍放行。开关只从 DB 读，忽略 body 内客户端声明。
// approved 记录本身仍为只读，由 service.update() 的独立护栏保证，与本字段无关。
router.get('/day-summary', requireAuth, wrap(async (req, res) => {
  res.json(await svc.daySummary(req.user, String(req.query.date || '')));
}));

// 22. 修改
router.put('/:id', requireAuth, wrap(async (req, res) => {
  res.json(serializeResult(await svc.update(req.user, Number(req.params.id), req.body || {})));
}));

// 23. 删除
router.delete('/:id', requireAuth, wrap(async (req, res) => {
  await svc.remove(req.user, Number(req.params.id));
  res.status(204).end();
}));

// 24. 提交（幂等）
router.post('/:id/submit', requireAuth, wrap(async (req, res) => {
  res.json(serializeResult(await svc.submit(req.user, Number(req.params.id))));
}));

// 26. 撤回（submitted → draft；提交者/项目 owner/admin）
router.post('/:id/withdraw', requireAuth, wrap(async (req, res) => {
  res.json(serializeResult(await svc.withdraw(req.user, Number(req.params.id))));
}));

// 27/28. 单条审核（挂在这里供审核页调用；行级权限在 service 内）
router.post('/:id/approve', requireRole('pm', 'admin'), wrap(async (req, res) => {
  res.json(serializeResult(await svc.audit(req.user, Number(req.params.id), 'approve')));
}));
router.post('/:id/reject', requireRole('pm', 'admin'), wrap(async (req, res) => {
  res.json(serializeResult(await svc.audit(req.user, Number(req.params.id), 'reject', req.body?.comment)));
}));

/**
 * 解析可选分页参数（limit / offset）。
 * 语义：
 *  - 未传（undefined / null / 空串）时 limit=0 表示「不分页」，offset=0，与历史行为完全一致；
 *  - 传了则必须分别是 1~1000 的整数与 >=0 的整数，否则抛 VALIDATION_ERROR。
 * 单次最多 1000 条，避免导出一类批处理把单次查询放大成全表扫描。
 * @param {Record<string, unknown>} query Express req.query
 * @returns {{limit: number, offset: number}}
 */
function parsePaging(query) {
  const isAbsent = v => v === undefined || v === null || String(v) === '';
  let limit = 0;
  let offset = 0;
  if (!isAbsent(query.limit)) {
    const n = Number(query.limit);
    if (!Number.isInteger(n) || n < 1 || n > 1000) {
      throw err('VALIDATION_ERROR', 'limit 需为 1~1000 的整数');
    }
    limit = n;
  }
  if (!isAbsent(query.offset)) {
    const n = Number(query.offset);
    if (!Number.isInteger(n) || n < 0) {
      throw err('VALIDATION_ERROR', 'offset 需为大于等于 0 的整数');
    }
    offset = n;
  }
  return { limit, offset };
}

// 18. 本人记录列表（自动限定本人；放最后避免与子路径冲突）
// 支持可选分页（limit/offset），供前端导出分批拉取；不传时行为与旧版完全一致（响应仍是数组）。
router.get('/', requireAuth, wrap(async (req, res) => {
  const { projectId, status, from, to } = req.query;
  const { limit, offset } = parsePaging(req.query);
  const conds = ['t.user_id = ?'];   // 强制本人，绝不接受 userId 等越权参数
  const params = [req.user.id];
  if (projectId) { conds.push('t.project_id = ?'); params.push(Number(projectId)); }
  if (status) { conds.push('t.status = ?'); params.push(status); }
  if (from) { conds.push('t.date >= ?'); params.push(from); }
  if (to) { conds.push('t.date <= ?'); params.push(to); }
  // 类型筛选并入 conds/params；LIMIT / OFFSET 的参数仍在最后追加。
  applyTypeFilter(await buildWorkTypeFilter(req.query.workType), conds, params);
  // LIMIT / OFFSET 仅以参数化（数值）方式追加，不拼接字符串
  const paging = limit > 0 ? ' LIMIT ? OFFSET ?' : '';
  if (limit > 0) params.push(limit, offset);
  const rows = await db.prepare(`
    SELECT t.*, u.name AS user_name, d.name AS dept_name, p.name AS project_name,
      wt.name AS work_type_name, wt.enabled AS work_type_enabled
    FROM timesheets t
    JOIN users u ON u.id = t.user_id
    LEFT JOIN departments d ON d.id = t.dept_id
    JOIN projects p ON p.id = t.project_id
    LEFT JOIN work_types wt ON wt.id = t.work_type_id
    WHERE ${conds.join(' AND ')}
    ORDER BY t.date DESC, t.id DESC${paging}`).all(...params);
  res.json(rows.map(serialize));   // 响应结构保持为数组
}));

// 21. 新增（放 GET / 之后无碍，POST 与 GET 路径互不冲突）
router.post('/', requireAuth, wrap(async (req, res) => {
  const result = await svc.create(req.user, req.body || {});
  res.status(201).json(serializeResult(result));
}));

export default router;
