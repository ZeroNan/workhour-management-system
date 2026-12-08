import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { err, wrap } from '../utils/http.js';
import { isDayLockEnabled, setDayLockEnabled } from '../services/systemConfigService.js';

const router = Router();

/** GET /api/system-config/daylock —— 读取全局开关状态（登录即可）。 */
router.get('/daylock', requireAuth, wrap(async (_req, res) => {
  res.json({ dayLockEnabled: await isDayLockEnabled() });
}));

/** PUT /api/system-config/daylock —— 写入全局开关状态（仅管理员）。 */
router.put('/daylock', requireAuth, requireRole('admin'), wrap(async (req, res) => {
  const value = req.body?.dayLockEnabled;
  if (typeof value !== 'boolean') {
    throw err('VALIDATION_ERROR', '开关取值必须为布尔值');
  }
  res.json({ dayLockEnabled: await setDayLockEnabled(value) });
}));

export default router;
