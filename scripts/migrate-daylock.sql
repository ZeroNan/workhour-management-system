-- 全局开关「该日工时已全部通过审核不可再填报」初始化迁移。
-- 幂等：使用 INSERT IGNORE，重复执行不会覆盖已被管理员切换为 '0' 的存量行。
-- 不改写任何存量行；不含 DDL；不含对 timesheets 的 UPDATE / DELETE。
INSERT IGNORE INTO app_meta (`key`, value) VALUES ('day_lock_after_approved', '1');
SELECT 'migrate-daylock done' AS result;
