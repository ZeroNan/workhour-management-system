// 工时类型字典只读路由：登录即可访问（三角色的填报与筛选都要用），返回裸数组。
import { Router } from 'express';
import { wrap } from '../utils/http.js';
import { requireAuth } from '../middleware/auth.js';
import { listWorkTypes } from '../services/workTypeService.js';

const router = Router();

// 33. 只读工时类型字典：全部启用项 + 已停用但仍有工时记录引用的项（deprecated=true）
router.get('/', requireAuth, wrap(async (_req, res) => {
  res.json(await listWorkTypes());
}));

export default router;
