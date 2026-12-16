-- =============================================================================
-- 工时管理系统 · 合同管理模块增量迁移（幂等）
-- 用法：mysql -h <host> -u <user> -p <db> < scripts/migrate-contract.sql
-- 约定：只建表、不迁移文件、不改写任何现有表与现有数据；可重复执行不报错。
--       scripts/init.sql 末尾追加了完全相同的一套 DDL，供全量初始化使用。
-- 口径：InnoDB / utf8mb4_general_ci；金额 DECIMAL(14,2)；业务日期 VARCHAR(10)；
--       时间戳 VARCHAR(32)；FK 仅指向 users(id) 或 contracts(id)；
--       invoice_id / payment_id / contract_audit_log.contract_id 不设 FK（仅供审计）。
-- =============================================================================

-- 1. 账号级授权：一行一 user_id；无行 = 全 0；库中保留原始四位，隐含 VIEW 不落库
CREATE TABLE IF NOT EXISTS contract_permissions (
  user_id     INT          NOT NULL,
  can_view    TINYINT(1)   NOT NULL DEFAULT 0,
  can_edit    TINYINT(1)   NOT NULL DEFAULT 0,
  can_upload  TINYINT(1)   NOT NULL DEFAULT 0,
  can_finance TINYINT(1)   NOT NULL DEFAULT 0,
  updated_by  INT          NULL DEFAULT NULL,
  updated_at  VARCHAR(32)  NOT NULL,
  PRIMARY KEY (user_id),
  CONSTRAINT fk_cp_user       FOREIGN KEY (user_id)    REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_cp_updater    FOREIGN KEY (updated_by) REFERENCES users(id),
  CONSTRAINT chk_cp_view      CHECK (can_view    IN (0,1)),
  CONSTRAINT chk_cp_edit      CHECK (can_edit    IN (0,1)),
  CONSTRAINT chk_cp_upload    CHECK (can_upload  IN (0,1)),
  CONSTRAINT chk_cp_finance   CHECK (can_finance IN (0,1))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- 2. 合同主数据：合同编号可空且填写时唯一（MySQL UNIQUE 允许多 NULL）；version 为 CAS 令牌
CREATE TABLE IF NOT EXISTS contracts (
  id          INT AUTO_INCREMENT PRIMARY KEY,
  name        VARCHAR(200)  NOT NULL,
  contract_no VARCHAR(100)  NULL DEFAULT NULL,
  doc_no      VARCHAR(100)  NULL DEFAULT NULL,
  amount      DECIMAL(14,2) NOT NULL,
  sign_date   VARCHAR(10)   NOT NULL,
  start_date  VARCHAR(10)   NOT NULL,
  end_date    VARCHAR(10)   NOT NULL,
  party_a     VARCHAR(200)  NOT NULL,
  party_b     VARCHAR(200)  NOT NULL,
  remark      TEXT          NULL,
  version     INT           NOT NULL DEFAULT 1,
  created_by  INT           NOT NULL,
  updated_by  INT           NULL DEFAULT NULL,
  created_at  VARCHAR(32)   NOT NULL,
  updated_at  VARCHAR(32)   NULL DEFAULT NULL,
  CONSTRAINT uk_contract_no  UNIQUE (contract_no),
  KEY idx_name      (name),
  KEY idx_doc_no    (doc_no),
  KEY idx_sign_date (sign_date, id),
  CONSTRAINT fk_ct_creator  FOREIGN KEY (created_by) REFERENCES users(id),
  CONSTRAINT fk_ct_updater  FOREIGN KEY (updated_by) REFERENCES users(id),
  CONSTRAINT chk_ct_amount  CHECK (amount > 0),
  CONSTRAINT chk_ct_period  CHECK (start_date <= end_date),
  CONSTRAINT chk_ct_version CHECK (version >= 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- 3. 开票记录：一合同多条；invoice_date 为日历日、不含时分
CREATE TABLE IF NOT EXISTS contract_invoices (
  id           INT AUTO_INCREMENT PRIMARY KEY,
  contract_id  INT           NOT NULL,
  invoice_date VARCHAR(10)   NOT NULL,
  amount       DECIMAL(14,2) NOT NULL,
  remark       TEXT          NULL,
  version      INT           NOT NULL DEFAULT 1,
  created_by   INT           NOT NULL,
  updated_by   INT           NULL DEFAULT NULL,
  created_at   VARCHAR(32)   NOT NULL,
  updated_at   VARCHAR(32)   NULL DEFAULT NULL,
  KEY idx_inv (contract_id, invoice_date, id),
  CONSTRAINT fk_ci_contract FOREIGN KEY (contract_id) REFERENCES contracts(id) ON DELETE RESTRICT,
  CONSTRAINT fk_ci_creator  FOREIGN KEY (created_by)  REFERENCES users(id),
  CONSTRAINT fk_ci_updater  FOREIGN KEY (updated_by)  REFERENCES users(id),
  CONSTRAINT chk_ci_amount  CHECK (amount > 0),
  CONSTRAINT chk_ci_version CHECK (version >= 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- 4. 收付款记录：direction 可空（仅展示/筛选标签，不参与汇总拆分）；单位不预填，由接口层保证
CREATE TABLE IF NOT EXISTS contract_payments (
  id                INT AUTO_INCREMENT PRIMARY KEY,
  contract_id       INT           NOT NULL,
  doc_no            VARCHAR(100)  NOT NULL,
  amount            DECIMAL(14,2) NOT NULL,
  payee_party       VARCHAR(200)  NOT NULL,
  direction         VARCHAR(10)   NULL DEFAULT NULL,
  payment_date      VARCHAR(10)   NOT NULL,
  handed_to_finance TINYINT(1)   NOT NULL DEFAULT 0,
  finance_handed_at VARCHAR(32)   NULL DEFAULT NULL,
  finance_handed_by INT           NULL DEFAULT NULL,
  remark            TEXT          NULL,
  version           INT           NOT NULL DEFAULT 1,
  created_by        INT           NOT NULL,
  updated_by        INT           NULL DEFAULT NULL,
  created_at        VARCHAR(32)   NOT NULL,
  updated_at        VARCHAR(32)   NULL DEFAULT NULL,
  KEY idx_pay       (contract_id, payment_date, id),
  KEY idx_direction (direction),
  CONSTRAINT fk_cpay_contract FOREIGN KEY (contract_id) REFERENCES contracts(id) ON DELETE RESTRICT,
  CONSTRAINT fk_cpay_creator  FOREIGN KEY (created_by)  REFERENCES users(id),
  CONSTRAINT fk_cpay_updater  FOREIGN KEY (updated_by)  REFERENCES users(id),
  CONSTRAINT chk_cpay_amount  CHECK (amount > 0),
  CONSTRAINT chk_cpay_dir     CHECK (direction IS NULL OR direction IN ('收款','付款')),
  CONSTRAINT chk_cpay_flag    CHECK (handed_to_finance IN (0,1)),
  CONSTRAINT chk_cpay_version CHECK (version >= 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- 5. 统一附件：5 类 category、软删除、随机存储名；invoice_id / payment_id 不设 FK（悬挂引用仅审计）
CREATE TABLE IF NOT EXISTS contract_attachments (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  contract_id   INT           NOT NULL,
  category      VARCHAR(20)   NOT NULL,
  invoice_id    INT           NULL DEFAULT NULL,
  payment_id    INT           NULL DEFAULT NULL,
  original_name VARCHAR(255)  NOT NULL,
  stored_name   VARCHAR(255)  NOT NULL,
  rel_path      VARCHAR(500)  NOT NULL,
  mime          VARCHAR(100)  NOT NULL,
  size_bytes    BIGINT        NOT NULL,
  sha256        CHAR(64)      NOT NULL,
  uploaded_by   INT           NOT NULL,
  uploaded_at   VARCHAR(32)   NOT NULL,
  deleted_at    VARCHAR(32)   NULL DEFAULT NULL,
  KEY idx_att         (contract_id, category, deleted_at),
  KEY idx_att_invoice (invoice_id),
  KEY idx_att_payment (payment_id),
  CONSTRAINT uk_ca_stored UNIQUE (stored_name),
  CONSTRAINT fk_ca_contract FOREIGN KEY (contract_id)  REFERENCES contracts(id) ON DELETE RESTRICT,
  CONSTRAINT fk_ca_uploader FOREIGN KEY (uploaded_by)  REFERENCES users(id),
  CONSTRAINT chk_ca_category CHECK (category IN
    ('contract_file','contract_draft','contract_scan','invoice_pdf','payment_voucher')),
  CONSTRAINT chk_ca_ref CHECK (
       (category IN ('contract_file','contract_draft','contract_scan') AND invoice_id IS NULL     AND payment_id IS NULL)
    OR (category = 'invoice_pdf'      AND invoice_id IS NOT NULL AND payment_id IS NULL)
    OR (category = 'payment_voucher'  AND invoice_id IS NULL     AND payment_id IS NOT NULL)
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- 6. 操作日志：contract_id 可为 NULL（授权变更无合同上下文），不设 FK（合同删除后日志留存）
CREATE TABLE IF NOT EXISTS contract_audit_log (
  id          BIGINT AUTO_INCREMENT PRIMARY KEY,
  contract_id INT          NULL DEFAULT NULL,
  action      VARCHAR(40)  NOT NULL,
  target_type VARCHAR(20)  NOT NULL,
  target_id   INT          NULL DEFAULT NULL,
  actor_id    INT          NOT NULL,
  actor_at    VARCHAR(32)  NOT NULL,
  detail      TEXT         NULL,
  KEY idx_log_contract (contract_id, actor_at),
  KEY idx_log_actor_at (actor_at),
  CONSTRAINT fk_cal_actor  FOREIGN KEY (actor_id) REFERENCES users(id),
  CONSTRAINT chk_cal_target CHECK (target_type IN ('contract','attachment','invoice','payment','permission'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
