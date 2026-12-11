// 工时类型字典服务：跨后端模块共享的口径单点。
// 负责：字典列表（含停用但被引用项）、写入侧启用项校验、查询侧筛选 SQL 片段、哨兵常量。
// 注意：MySQL 版 db.prepare(...).get/all 返回 Promise，涉及 DB 的函数一律 async + await。
import db from '../db.js';
import { err } from '../utils/http.js';

/** 未分类哨兵：只用于查询侧，不进字典表、不可写入。 */
export const UNCLASSIFIED = '__unclassified__';
/** 未分类展示文案：空值 / 悬空引用 / 非法残留统一显示它。 */
export const UNCLASSIFIED_LABEL = '未分类';

/**
 * 只读字典列表：全部启用项 + 已停用但仍有 timesheets 引用的项（标注 deprecated）。
 * 返回裸数组的 camelCase 映射，供 GET /api/work-types 直接响应。
 * 仅字典列表本身按 enabled 过滤并保留「停用但被引用」项；4 处筛选 SQL 一律不加 wt.enabled 条件。
 * 依赖 idx_ts_work_type 支撑 EXISTS 子查询。
 * @returns {Promise<Array<{id:number,code:string,name:string,sortOrder:number,isDefault:boolean,enabled:boolean,deprecated:boolean}>>}
 */
export async function listWorkTypes() {
  const rows = await db.prepare(`
    SELECT wt.id, wt.code, wt.name, wt.sort_order, wt.is_default, wt.enabled
    FROM work_types wt
    WHERE wt.enabled = 1
       OR (wt.enabled = 0 AND EXISTS (SELECT 1 FROM timesheets t WHERE t.work_type_id = wt.id))
    ORDER BY wt.enabled DESC, wt.sort_order, wt.id`).all();
  return rows.map(r => ({
    id: Number(r.id),
    code: r.code,
    name: r.name,
    sortOrder: Number(r.sort_order),
    isDefault: r.is_default === 1,
    enabled: r.enabled === 1,
    deprecated: r.enabled !== 1,
  }));
}

/**
 * 写入侧校验：只接受「当前启用字典项」的 id；其余一律 400 INVALID_WORK_TYPE。
 * 覆盖：停用值 / 空串 / __unclassified__ / 任意字符串 / 不存在的 id / 非正整数。
 * @param {unknown} v 请求体 workTypeId 的值
 * @returns {Promise<number>} 通过校验的字典 id
 */
export async function resolveEnabledWorkTypeId(v) {
  const id = Number(v);
  if (!Number.isInteger(id) || id <= 0) throw err('INVALID_WORK_TYPE', '工时类型无效');
  const row = await db.prepare('SELECT id FROM work_types WHERE id = ? AND enabled = 1').get(id);
  if (!row) throw err('INVALID_WORK_TYPE', '工时类型无效或已停用');
  return id;
}

/**
 * 生成类型筛选的 WHERE 片段（调用方查询必须已含
 *   LEFT JOIN work_types wt ON wt.id = t.work_type_id）。
 * 四种输入：
 *  - '' / 不传 → { sql: '', params: [] }（全部＝恒等筛选，不追加任何类型 WHERE）
 *  - '__unclassified__' → 空值或悬空引用（不加 wt.enabled 条件）
 *  - 正整数串 → 精确等于该 id 且 wt.id IS NOT NULL（排除悬空引用，停用项仍可筛）
 *  - 其它 → 400 VALIDATION_ERROR「workType 参数非法」
 * 说明：无 IO 的纯函数，按架构设计 §1.7 保持同步返回；调用方统一用 await 兼容。
 * @param {unknown} raw req.query.workType
 * @returns {{sql: string, params: number[]}}
 */
export function buildWorkTypeFilter(raw) {
  const v = raw == null ? '' : String(raw).trim();
  if (v === '') return { sql: '', params: [] };
  if (v === UNCLASSIFIED) {
    // NULL 值时 LEFT JOIN 同样匹配不到；写成两项语义更显式。
    return { sql: ' AND (t.work_type_id IS NULL OR wt.id IS NULL)', params: [] };
  }
  const id = Number(v);
  if (!Number.isInteger(id) || id <= 0) throw err('VALIDATION_ERROR', 'workType 参数非法');
  // wt.id IS NOT NULL：悬空引用只归「未分类」，不被任何具体类型命中（互斥且完备）。
  // 不加 wt.enabled 条件：已停用字典项仍按其原 id 独立可筛（口径 a / f）。
  return { sql: ' AND t.work_type_id = ? AND wt.id IS NOT NULL', params: [id] };
}

/**
 * WPS 同步专用：按稳定编码查当前启用字典项 id；未命中/停用返回 null（由调用方决定 422 语义）。
 * 不复用 resolveEnabledWorkTypeId（会抛 400 INVALID_WORK_TYPE，破坏 WPS 整批 422 INVALID_RECORD 契约）。
 * @param {unknown} code 稳定编码（dev / ops / mgmt）
 * @returns {Promise<number|null>} 启用字典项 id，或 null
 */
export async function getEnabledWorkTypeIdByCode(code) {
  const row = await db.prepare('SELECT id FROM work_types WHERE code = ? AND enabled = 1').get(String(code));
  return row ? Number(row.id) : null;
}
