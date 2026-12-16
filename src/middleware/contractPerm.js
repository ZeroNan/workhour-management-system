// 合同模块权限中间件：admin 隐式全权、隐含 VIEW、零缓存每请求读表。
// 权限链路：sessionParser → requireAuth → requireContractPerm(...codes) → wrap(handler)。
import { requireRole } from './auth.js';
import { err } from '../utils/http.js';
import { effectivePerms } from '../services/contractPermissionService.js';

const CODE_FIELD = Object.freeze({
  VIEW: 'view', EDIT: 'edit', UPLOAD: 'upload', FINANCE: 'finance',
});

/** 授权读写仅 admin；直接复用既有 requireRole（含未登录 / 首次改密 / 角色判定）。 */
export const requireContractAdmin = requireRole('admin');

/**
 * 需要若干有效权限码；结果挂 req.contractPerm 供 handler 复用。
 * 单次请求内只查一次权限（已有 req.contractPerm 则复用），跨请求零缓存。
 * @param {...string} codes 'VIEW' | 'EDIT' | 'UPLOAD' | 'FINANCE'
 */
export function requireContractPerm(...codes) {
  const wanted = codes.map((c) => {
    if (!Object.prototype.hasOwnProperty.call(CODE_FIELD, c)) {
      throw new Error('[contractPerm] 未注册权限码: ' + c);
    }
    return CODE_FIELD[c];
  });
  return (req, _res, next) => {
    if (!req.user) return next(err('UNAUTHORIZED', '未登录或登录已过期'));
    if (req.user.mustChangePassword) return next(err('FORBIDDEN', '首次登录请先修改密码'));
    const finish = (perms, isAdmin) => {
      req.contractPerm = perms;
      req.contractPermIsAdmin = isAdmin;
      for (const field of wanted) {
        if (!perms[field]) return next(err('FORBIDDEN', '无权访问该接口'));
      }
      next();
    };
    if (req.contractPerm) return finish(req.contractPerm, Boolean(req.contractPermIsAdmin));
    Promise.resolve()
      .then(() => effectivePerms(req.user))
      .then(({ perms, isAdmin }) => finish(perms, isAdmin))
      .catch(next);
  };
}
