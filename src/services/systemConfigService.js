import db from '../db.js';

/** 全局「审核通过日锁定」开关在 app_meta 表中的键名。 */
export const DAY_LOCK_KEY = 'day_lock_after_approved';

/**
 * 读取全局开关状态：零缓存、实时查库。
 *
 * 仅当显式 value === '0' 判定为 OFF（放行）；key 缺失、异常值、查询异常一律按
 * ON（限制生效）处理，保持系统原有默认行为。查询异常不得把原本可以成功的工时
 * 写入变成 500，因此整条查询用 try/catch 兜底并回退到 ON。
 *
 * @returns {Promise<boolean>} true=ON（限制生效），false=OFF（放行）
 */
export async function isDayLockEnabled() {
  try {
    const row = await db
      .prepare('SELECT value FROM app_meta WHERE `key` = ?')
      .get(DAY_LOCK_KEY);
    return !(row && row.value === '0');
  } catch (e) {
    console.warn('[wtms] daylock config read failed, fallback ON', e?.message || e);
    return true;
  }
}

/**
 * 写入全局开关状态（幂等 upsert）。
 *
 * 不吞写入异常：写失败必须让路由层返回错误，避免管理员误以为已生效。
 *
 * @param {boolean} enabled true=ON（限制生效），false=OFF（放行）
 * @returns {Promise<boolean>} 实际生效的开关值
 */
export async function setDayLockEnabled(enabled) {
  if (typeof enabled !== 'boolean') {
    throw new TypeError('dayLockEnabled must be boolean');
  }
  await db
    .prepare('INSERT INTO app_meta (`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)')
    .run(DAY_LOCK_KEY, enabled ? '1' : '0');
  return enabled;
}
