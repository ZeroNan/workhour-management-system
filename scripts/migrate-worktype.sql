-- ============================================================
-- 工时管理系统 · 工时类型（worktype）增量迁移
-- 适用：远端 MySQL 8.0+ workhour 库（本地 wtms 库同样适用）
-- 执行方式（由 DBA 在能连库的机器上执行；本环境只写文件、不执行、不连库）：
--   mysql -h <host> -P <port> -u <user> -p <db> < scripts/migrate-worktype.sql
-- 特性：纯 additive（只新增表 / 列 / 索引 / 字典行），可重复执行（幂等）。
--       ★ 不含任何 UPDATE / DELETE 存量 timesheets 行的语句 ★
-- 库上下文由调用方的连接 / USE 决定，脚本内不写死库名。
-- 上线顺序（不可颠倒）：DBA 备份 → DBA 执行本脚本 → 执行验证 SQL → 再发布代码。
-- ============================================================

-- 1) 字典表（幂等；生成列唯一约束保证「默认项全局唯一」，种子改名 / 停用 / 排序由 DBA 维护）
CREATE TABLE IF NOT EXISTS work_types (
  id           INT PRIMARY KEY AUTO_INCREMENT,
  code         VARCHAR(50) NOT NULL UNIQUE,          -- 稳定编码：dev / ops / mgmt
  name         VARCHAR(50) NOT NULL,                 -- 展示名；改名按引用实时生效（口径 f）
  sort_order   INT         NOT NULL DEFAULT 0,       -- 排序（预留）
  is_default   TINYINT     NOT NULL DEFAULT 0,       -- 默认标记：全局唯一（研发）
  enabled      TINYINT     NOT NULL DEFAULT 1,       -- 启用状态：软停用不删行（预留）
  created_at   VARCHAR(32) NOT NULL,                 -- 'YYYY-MM-DD HH:mm:ss' 服务器本地时间
  updated_at   VARCHAR(32) NOT NULL,
  -- 生成列：仅 is_default=1 的行参与唯一约束（MySQL UNIQUE 允许多个 NULL），
  -- DB 级保证「默认项全局唯一」；若目标库不支持生成列，可整行删去与 uq 约束，
  -- 改由种子 / 运维约定保证。
  default_flag TINYINT GENERATED ALWAYS AS (CASE WHEN is_default = 1 THEN 1 ELSE NULL END) STORED,
  UNIQUE KEY uq_work_types_default (default_flag),
  CONSTRAINT chk_wt_default CHECK (is_default IN (0,1)),
  CONSTRAINT chk_wt_enabled CHECK (enabled IN (0,1))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- 2) 三条种子（INSERT IGNORE：已存在即跳过，不覆盖 DBA 后续的改名 / 停用 / 排序）
INSERT IGNORE INTO work_types (id, code, name, sort_order, is_default, enabled, created_at, updated_at) VALUES
  (1, 'dev',  '研发', 1, 1, 1, '2026-12-01 00:00:00', '2026-12-01 00:00:00'),
  (2, 'ops',  '运维', 2, 0, 1, '2026-12-01 00:00:00', '2026-12-01 00:00:00'),
  (3, 'mgmt', '管理', 3, 0, 1, '2026-12-01 00:00:00', '2026-12-01 00:00:00');

-- 3) timesheets 新增可空类型引用列。
--    MySQL 8 无 ADD COLUMN IF NOT EXISTS，用 information_schema 判断 + PREPARE
--    动态 SQL 保证重复执行不报 1060（列已存在）/ 1061（索引已存在）。
--    INT NULL DEFAULT NULL：存字典 id（非自由文本），不加任何外键（口径 f：
--    物理删除字典行后原引用须归入「未分类」），显式列名 INSERT 自动落 NULL。
SET @db := DATABASE();
SET @has_col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'timesheets' AND COLUMN_NAME = 'work_type_id');
SET @ddl := IF(@has_col = 0,
  'ALTER TABLE timesheets ADD COLUMN work_type_id INT NULL DEFAULT NULL AFTER hours',
  'SELECT ''work_type_id already exists'' AS note');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 4) 索引（幂等；支撑 4 处筛选、停用项 EXISTS 子查询与 byType 分组）
SET @has_idx := (SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'timesheets' AND INDEX_NAME = 'idx_ts_work_type');
SET @ddl2 := IF(@has_idx = 0,
  'ALTER TABLE timesheets ADD INDEX idx_ts_work_type (work_type_id)',
  'SELECT ''idx_ts_work_type already exists'' AS note');
PREPARE stmt2 FROM @ddl2;
EXECUTE stmt2;
DEALLOCATE PREPARE stmt2;

-- 5) 验证提示（DBA 执行后按 docs/iteration-worktype/design-worktype.md §9.4 逐条核对：
--    字典 3 行、研发 is_default=1、新列 Null=YES / Default=NULL、索引存在、存量行数与工时零改动）
SELECT 'migrate-worktype done' AS result;
