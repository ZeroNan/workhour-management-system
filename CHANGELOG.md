# 更新日志 (Changelog)

本文件遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/) 规范，
版本号遵循 [语义化版本 (Semantic Versioning)](https://semver.org/lang/zh-CN/)。

## [Unreleased]

> **本次迭代上线说明**：可直接上线、迁移脚本可选：配置缺失按开启处理，升级后行为零变化（默认保持原有「审核通过后不可再填报」限制，仅管理员可在「系统设置」中关闭）。

> **升级前置：存量库必须先执行 `scripts/migrate-worktype.sql`**（DBA 备份 → 执行幂等迁移 → 验证 SQL → 再发布代码）。迁移为纯 additive：只新增字典表、三条种子、可空列与索引，不改写任何存量工时记录。全新部署使用更新后的 `scripts/init.sql` / `scripts/init-workhour.sql`，无需再执行迁移脚本。

### 新增 (Added)
- 「审核通过后禁止继续填报」全局开关：新增 `GET /api/system-config/daylock`（登录即可读，返回 `{dayLockEnabled:boolean}`）与 `PUT /api/system-config/daylock`（body `{dayLockEnabled:boolean}`，仅 admin，否则 403）两个配置接口；新增 `day_lock_after_approved` 配置项（缺失按开启处理）。
- 基础数据管理新增「系统设置」tab：原生 checkbox 即点即存、PUT 后实时读回写、读失败显示可见错误并禁用 toggle，不设独立保存按钮；状态文案为「已开启 / 已关闭」。
- 工时类型字典：新增 `work_types` 表与三条种子（研发 / 运维 / 管理），提供只读接口 `GET /api/work-types`（需登录、返回裸数组，含「已停用但仍有工时记录引用」并标注 `deprecated` 的项）；`timesheets` 新增可空列 `work_type_id INT NULL DEFAULT NULL`（存字典引用、不加外键）与索引 `idx_ts_work_type`。
- 新增表单必填「工时类型 *」下拉（默认取字典 `isDefault` 项）、编辑弹窗类型回填与「未分类（保持原值）」；`POST` / `PUT /api/timesheets` 接收可选 `workTypeId`，服务端按当前启用字典项二次校验。
- 4 处类型筛选（工时统计 astats / 我的工时列表及其 CSV·Excel 导出 / 全部工时信息 / 项目统计及其导出），默认均「全部」；新增虚拟「未分类」选项（空值与悬空引用），空 / 悬空 / 非法残留统一显示「未分类」，统计里独立成组。
- 4 处「类型」列：全部工时信息列表（第 6 列）、我的工时列表（第 4 列）、我的工时导出文件（第 4 列）、项目统计导出文件（第 2 列，口径标注列，取已应用筛选）。
- 工时统计页新增「按工时类型」静态汇总表（类型 / 工时 / 占比 / 记录数；位于 KPI 卡区与图表区之间），「未分类」独立一行，合计与 KPI 总工时同源相等，随小时 / 人天切换换算；不新增 KPI 卡、不新增 ECharts 图。
- 新增错误码 `INVALID_WORK_TYPE`(400)：POST / PUT 传入非「当前启用字典项」的 `workTypeId` 时拒绝且不落库；`workType` 查询参数非法沿用 `VALIDATION_ERROR`(400)。
- 管理员专属「工时统计」页（导航仅 admin 可见）：按日期范围（默认本年 1 月 1 日 ~ 今天）与统计口径（全部状态 / 仅已通过）聚合总工时、记录数、涉及项目 / 部门 / 人数四项 KPI，双图表（各部门条形图、各项目环形图，本地 vendor ECharts，加载失败自动降级为提示 + 数据矩阵）与「项目 × 部门」明细矩阵；新增只读接口 `GET /api/stats/admin/overview`。
- 人员排序：支持在人员管理中维护「排列顺序」，统计页面与导出沿用该顺序。**升级前置：存量库必须先执行 `scripts/migrate-user-sort.sql`**（全新部署的 `init.sql` 已包含该列，无需执行）。
- 工时记录列表支持导出 CSV / Excel。
- 导出范围与列表视图一致：沿用当前筛选条件，仅含本人记录。
- 导出支持较大数据量，并提供进度与结果提示。
- 工时相关列表（我的记录 / 工时审核 / 全部工时）列宽支持拖拽调整，刷新后保持。
- 项目统计支持多选项目并一次性导出汇总结果；未选择或全选时按全部可见项目汇总。
- WPS 同步接口 V1.2 支持可选 `workTypeCode`（批次默认 + 记录级覆盖），按当前启用字典解析写入 `work_type_id`；不传仍落 NULL、老脚本零改动；非法 / 停用编码整批 422 拒绝。无需数据库迁移、不回填历史数据。

### 变更 (Changed)
- `day-summary.editable` 语义澄清：表示「该日能否新增 / 移入工时」，受全局开关 `day_lock_after_approved` 条件化；`approved` 记录本身始终只读，由 `update()` 状态机独立保证，与开关无关。
- 月度视图「整日锁定」条件化：仅当全局开关开启且当日记录全部 `approved` 时才置只读；开关关闭时已通过日期仍可继续录入，legend 文案随之切换；配置读取失败 fail-safe 到开启、不白屏。
- `GET /api/timesheets`、`/all`、`/monthly` 响应每条新增 `workTypeId` / `workTypeName` / `workTypeDisabled` 三个可选字段；`GET /api/stats/admin/overview` 新增 `byType` 分组；所有既有接口在未传 `workType` 时行为与响应结构不变（仅新增可选字段），结果与迭代前逐条一致。
- 插入新列后列宽记忆键升级为 `fill-list-v2` / `admin-list-v2`（`audit-list` 列结构不变、保持原键），避免历史 localStorage 按列索引记忆串列；`makeTableResizable` 本体不改。
- 字典接口失败时新增表单 / 编辑弹窗显示可见错误并禁用保存按钮，4 处筛选下拉显示 disabled 占位且不追加 `workType` 条件（等价「全部」），其它页面照常渲染，不硬编码三项、不静默空下拉。
- 「工时统计」页新增显示单位切换（小时 / 人天）：页头右上分段按钮直接切换，1 人天 = 7 小时（换算来源 `util.js` 的 `HOURS_PER_DAY`），人天保留 2 位小数；KPI、双图表、明细矩阵同步换算，选择持久化到浏览器本地（默认小时）。纯显示层换算，不改接口入参与存储口径。
- 工时记录列表接口新增可选分页能力，用于支持导出分批取数；不传参数时行为不变。
- 导出的「工时(h)」列改为数值格式，便于在 Excel 中求和与透视。
- 对接文档 `docs/integration-wps.md` 升级 V1.2（字段表、请求示例、VBA/JSA、错误码、FAQ、变更记录）；`docs/architecture-v2.md` 同步修正 WPS sync 类型口径。

### 安全 (Security)
- 写入侧 `workTypeId` 服务端二次校验（仅接受当前启用字典项 id），查询侧类型参数一律参数化、禁止拼接用户输入；所有涉及类型的 SQL 统一 `LEFT JOIN work_types wt`，不加 `wt.enabled` 条件。
- CSV 导出增加公式注入防护：易被表格软件当作公式的内容按文本导出（新增「类型」列同样经过防护）。

### 修复 (Fixed)
- 验证码错误由 500 修正为 400 `INVALID_CAPTCHA`；`err()` 对未注册错误码改为 fail-fast（构造期抛显式错误，不再静默劣化为 500）。
- WPS 同步：幂等重放前移到业务校验之前——单日工时较大的批次重放不再被 400 `HOURS_EXCEEDED` 抢先拒绝（重放返回 200 `duplicate:true`；同 Key 不同内容返回 409）。
- 变更类接口（新增/修改/提交/撤回/通过/退回）响应统一 camelCase，不再泄漏 `user_id` / `dept_id` / `owner_id` 等内部字段。
- 月度视图：整日已通过的日期，空单元格同样置为只读，与"界面即约束"一致（此前保存时才报 409）。

## [2.1.0] - 2026-12-16

> 合同管理模块（增量迭代，零回归）。**上线前置**：存量库先执行 `scripts/migrate-contract.sql`（幂等、只建表不迁移文件）；全新部署使用已同步 6 张表 DDL 的 `scripts/init.sql`。发版请使用 `scripts/deploy/release-contract.sh`（rsync 显式 `--exclude data/`）；上线后由 admin 在「基础数据管理 → 合同权限」完成授权再冒烟。

### 新增 (Added)
- 6 张新表：`contract_permissions` / `contracts` / `contract_invoices` / `contract_payments` / `contract_attachments` / `contract_audit_log`；不改任何现有表与现有接口行为。
- 账号级授权：admin 隐式全权；`can_view / can_edit / can_upload / can_finance` 四开关零缓存实时读，EDIT/UPLOAD/FINANCE 自动隐含 VIEW（不落库）；授权变更写 `permission.grant` 日志含前后权限位；基础数据管理新增第 5 个「合同权限」tab（即点即存 + 成功回读 + 失败回滚）。
- 合同台账：主数据 CRUD、`version` 乐观锁（`expectedVersion` 随 GET 返回，命中 0 行 409 `STATE_CONFLICT`）、编号可空且填写时唯一、日期严格日历日且不晚于服务端今天、金额 `DECIMAL(14,2)` > 0 且最多两位。
- 服务端分页列表（默认 1/20、上限 100、`total` 为筛选全量、稳定排序）、唯一筛选构造器（小驼峰白名单）、SQL 侧聚合的已开票/已收付汇总列与附件数；`GET /export` 按当前筛选全量导出，前端 SheetJS 生成 xlsx、缺失降级 CSV+BOM，>5000 行给性能提示。
- 三类合同附件 + 发票附件 + 收付款凭证：`multer` diskStorage 临时区、20MB/20 文件/200MB 技术层防滥用上限、危险扩展名+MIME 黑名单、随机存储名与服务端 `rel_path`、sha256、补偿式一致性（失败无孤儿）、鉴权下载四重校验、RFC 5987 文件名与 `nosniff`、PDF `inline` 预览 / `?download=1` 强制下载、软删除且文件仍留在磁盘与备份。
- 多次开票 / 收付款记录：开票日期为日期控件且不强制发票 PDF；收付款公文编号手填、单位可选该合同甲方/乙方或手填且默认不预填、方向可空、收付款日期参与排序、记账标记记录操作人/时间且允许改回；记录删除事务内联动附件软删除并留痕。
- 操作日志：统一 `<target>.<verb>` 动作字典；`GET /:id/audit-log` 归 VIEW、支持分页；详情第 5 个 tab 查看。
- 新增错误码 `DUPLICATE_CONTRACT_NO`(400) / `INVALID_ATTACHMENT`(400) / `FILE_TOO_LARGE`(413)；新增依赖 `multer`；`data/contracts/` 纳入 `scripts/backup.sh` 备份包（含软删文件，独立轮转）。
- 前端新增「合同管理」菜单（按 `state.contractPerm.view` 显隐）、`views-contract.js`（筛选/分页/导出/五 tab/汇总卡/表单与上传弹窗/日志分页）；`api.js` 仅追加 `upload` / `download` / URL helper，`request()` 与 401 拦截不变。
- 冒烟脚本追加 5 项合同接口检查：未登录下载 401、列表分页、权限位读取、无 EDIT 写 403、无 VIEW 读 403。

### 变更 (Changed)
- 汇总与差额一律 SQL 侧聚合；超额仅提示、不拦截保存。
- 收付款 `doc_no` / `payee_party` 在冻结 DDL 中为 `NOT NULL`，空串 `''` 统一表示「未填」：前端表单、列表、导出、日志、筛选均按空值处理，不触发必填报错、不显示 `undefined`。

### 安全 (Security)
- 附件存于 `data/contracts/<contract_id>/<随机名>`，不在 `public/` 下，不能由 `express.static` 直接访问；下载必须经 Express 鉴权路由。
- 上传权限先行（`requireAuth` → 有效权限位 → multer），发票附件/凭证需 UPLOAD + FINANCE；登录 / VIEW / 合同归属 / 软删四重校验缺一即 404，不泄露存在性。
- 发版脚本 `release-contract.sh` 显式 `--exclude data/`；通用 `scripts/deploy/deploy.sh` 已同步补齐 `--exclude 'data/'`（2026-12-16），`--delete` 不再删除服务器 `data/contracts/` 附件目录。

## [2.0.0] - 2026-09

### 新增 (Added)
- 后端化重构：从 v1 单文件前端（localStorage）迁移至 Node.js + Express + MySQL 架构。
- 三方角色：管理员 (admin)、项目负责人 (pm)、研发人员 (dev)。
- 工时填报：按项目、按天填报，含任务描述与工时数，单日合计上限校验。
- 审核流：草稿 → 待审核 (submitted) → 通过 (approved) / 退回 (rejected)，退回须填意见；PM 禁止自审。
- 统计与导出：按项目/按月的成员工时矩阵，支持 Excel 导出（仅姓名）。
- 报表：每日项目日报（PM/管理员）、日报看板（全员）。
- WPS 集成：开放 API（`POST /api/integrations/wps/sync`）以 API Key 鉴权，将 WPS 脚本的工时批量写入为「待审核」，支持限流、幂等与审计日志；管理员端「集成管理」菜单可管理密钥与查看日志。
- 登录安全：图片验证码、账号锁定策略、首登强制改密。

### 变更 (Changed)
- 服务默认端口由 3000 改为 3456。
- 登录页移除测试账号提示。

### 安全 (Security)
- `.env` 等含密配置文件通过 `.gitignore` 排除，不进入版本库。
- 数据库密码仅允许来自环境变量 / `.env`，禁止硬编码。
- API Key 库内仅存 SHA-256 哈希，明文仅创建时一次性返回。

## [1.0.0] - 2026-09（v1 基线）

- 单文件 SPA 演示版（localStorage 存储），见 `legacy/v1-index.html`。
