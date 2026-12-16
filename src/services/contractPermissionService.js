// 合同模块账号级授权：零缓存实时读、admin 隐式全权、隐含 VIEW 只在读取时计算。
// K-05：库里保留四个原始位；effectiveView = can_view OR can_edit OR can_upload OR can_finance。
import db from '../db.js';
import { err } from '../utils/http.js';
import { nowStr } from '../utils/date.js';
import { log, ACTION } from './contractAuditService.js';

/** 授权写入接受的四个小驼峰位（顺序固定，前端勾选表与日志 detail 共用）。 */
export const PERM_BITS = Object.freeze(['canView', 'canEdit', 'canUpload', 'canFinance']);
const ZERO_BITS = Object.freeze({ canView: 0, canEdit: 0, canUpload: 0, canFinance: 0 });
const FULL_PERMS = Object.freeze({ view: 1, edit: 1, upload: 1, finance: 1 });
const ZERO_PERMS = Object.freeze({ view: 0, edit: 0, upload: 0, finance: 0 });
const RAW_SELECT = 'SELECT can_view, can_edit, can_upload, can_finance FROM contract_permissions WHERE user_id = ?';

/** 从原始行计算有效权限位；隐含 VIEW 不落库。 */
export function effectiveFromRaw(row) {
  const view = Number((row && row.can_view) || 0);
  const edit = Number((row && row.can_edit) || 0);
  const upload = Number((row && row.can_upload) || 0);
  const finance = Number((row && row.can_finance) || 0);
  return {
    view: view || edit || upload || finance ? 1 : 0,
    edit, upload, finance,
  };
}

/** 原始行 → 四个小驼峰位。 */
function bitsFromRow(row) {
  if (!row) return { ...ZERO_BITS };
  return {
    canView: Number(row.can_view) || 0,
    canEdit: Number(row.can_edit) || 0,
    canUpload: Number(row.can_upload) || 0,
    canFinance: Number(row.can_finance) || 0,
  };
}

/** 严格校验四个 0/1 位（布尔与 '0'/'1' 亦按 0/1 归一化）。 */
function normalizeBits(bits) {
  const body = bits || {};
  const out = {};
  for (const key of PERM_BITS) {
    const v = body[key];
    let n;
    if (v === 0 || v === 1) n = v;
    else if (v === '0') n = 0;
    else if (v === '1') n = 1;
    else if (typeof v === 'boolean') n = v ? 1 : 0;
    else throw err('VALIDATION_ERROR', `权限位 ${key} 必须为 0 或 1`);
    out[key] = n;
  }
  return out;
}

/**
 * 读取当前用户的有效权限（零缓存：每次调用都读表；admin 短路不查表）。
 * @param {{id: number, role: string}} user req.user
 * @returns {Promise<{perms: {view:number,edit:number,upload:number,finance:number}, isAdmin: boolean}>}
 */
export async function effectivePerms(user) {
  if (user && user.role === 'admin') {
    return { perms: { ...FULL_PERMS }, isAdmin: true };
  }
  const row = await db.prepare(RAW_SELECT).get(user ? user.id : null);
  return { perms: effectiveFromRaw(row), isAdmin: false };
}

/**
 * 授权列表：账号候选 + 四位原始值 + effective 有效位 + updatedAt。
 * 复用 /api/users 的字段口径（id/username/name/role/deptName）。
 * @returns {Promise<object[]>}
 */
export async function listPermissions() {
  const rows = await db.prepare(`
    SELECT u.id, u.username, u.name, u.role, u.sort_order AS sortOrder,
           d.name AS deptName,
           COALESCE(p.can_view, 0)    AS can_view,
           COALESCE(p.can_edit, 0)    AS can_edit,
           COALESCE(p.can_upload, 0)  AS can_upload,
           COALESCE(p.can_finance, 0) AS can_finance,
           p.updated_at AS updatedAt
    FROM users u
    LEFT JOIN departments d ON d.id = u.dept_id
    LEFT JOIN contract_permissions p ON p.user_id = u.id
    ORDER BY u.sort_order, u.id`).all();
  return rows.map((r) => {
    const bits = bitsFromRow(r);
    return {
      id: r.id, username: r.username, name: r.name, role: r.role, deptName: r.deptName,
      ...bits,
      effective: r.role === 'admin' ? { ...FULL_PERMS } : effectiveFromRaw(r),
      updatedAt: r.updatedAt === undefined ? null : r.updatedAt,
    };
  });
}

const grantTx = db.transaction(async (userId, bits, actorId) => {
  const id = Number(userId);
  if (!Number.isInteger(id) || id <= 0) throw err('VALIDATION_ERROR', '用户 id 非法');
  const after = normalizeBits(bits);
  const user = await db.prepare('SELECT id, username, name, role FROM users WHERE id = ?').get(id);
  if (!user) throw err('NOT_FOUND', '账号不存在');
  const before = bitsFromRow(await db.prepare(RAW_SELECT).get(id));
  const at = nowStr();
  await db.prepare(`
    INSERT INTO contract_permissions
      (user_id, can_view, can_edit, can_upload, can_finance, updated_by, updated_at)
    VALUES (?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE
      can_view = VALUES(can_view), can_edit = VALUES(can_edit),
      can_upload = VALUES(can_upload), can_finance = VALUES(can_finance),
      updated_by = VALUES(updated_by), updated_at = VALUES(updated_at)`).run(
    id, after.canView, after.canEdit, after.canUpload, after.canFinance, actorId, at,
  );
  // K-12：授权变更 contract_id = NULL；detail 含目标账号与前后权限位；操作人由 actor_id 列承载。
  await log({
    contractId: null, action: ACTION.PERMISSION_GRANT, targetType: 'permission',
    targetId: id, actorId, detail: { targetUserId: id, targetUsername: user.username, before, after },
  });
  // 回读生效值（目标账号下一次请求即按此生效，零缓存）。
  const row = await db.prepare(RAW_SELECT).get(id);
  const effective = user.role === 'admin' ? { ...FULL_PERMS } : effectiveFromRaw(row);
  return { userId: id, ...bitsFromRow(row), effective, updatedAt: at };
});

/**
 * 按账号设置四个开关（仅 admin 路由可调用），事务内写权限 + 日志。
 * @param {number} userId 目标账号 id
 * @param {object} bits 四位 0/1
 * @param {number} actorId 操作人（取 req.user.id）
 */
export async function grant(userId, bits, actorId) {
  return grantTx(userId, bits, actorId);
}

/** 供中间件/测试使用的全 0 有效位常量。 */
export const EMPTY_PERMS = ZERO_PERMS;
