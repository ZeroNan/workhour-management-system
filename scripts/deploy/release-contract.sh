#!/usr/bin/env bash
# =============================================================================
# 工时管理系统 · 合同管理模块发版脚本（单文件 / 自包含，不动通用 deploy.sh）
#
# 【为什么仍建议用本脚本发版合同模块】
#   通用 deploy.sh 已于 2026-12-16 补齐 --exclude data/，不会再删服务器附件；
#   但合同模块上线还需 DB 迁移、附件目录赋权与固定顺序校验，本脚本把这些纳入一键流程，
#   并显式 --exclude data/ 双保险，不修改 deploy.sh。
#
# 【发版顺序（不可调换）】
#   0. precheck  只读预检（脚本语法 / 迁移幂等文本 / 本地测试 / 生产表基线 / SSH）
#   1. migrate   执行 scripts/migrate-contract.sql（幂等，只建表不迁移文件）
#   2. deploy    代码发布（--exclude data/）→ npm install --omit=dev
#               → 附件目录 chown 给运行用户 → 重启 workhour
#   3. verify    HTTP 冒烟（合同路由可达 / 未登录 401 / 静态资源 200）
#   一键：bash scripts/deploy/release-contract.sh all
#         SSH_KEY=/path/to/key bash scripts/deploy/release-contract.sh deploy
#
# 【凭据约定】
#   - 连接信息从既有 scripts/deploy/deploy.sh 读取（不硬编码 IP / 用户 / 端口）。
#   - DB 凭据只从项目根 .env 经 dotenv 读取，绝不写入脚本、绝不打印、绝不进命令行。
#   - SSH 密钥由 SSH_KEY 环境变量指定，不落盘、不回显。
#   - 冒烟只发未登录请求，不写任何业务数据。
# =============================================================================
set -euo pipefail

MODE="${1:-precheck}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DEPLOY_SH="$ROOT/scripts/deploy/deploy.sh"
MIGRATE_SQL="$ROOT/scripts/migrate-contract.sql"
STAMP="$(date +%Y%m%d-%H%M%S)"

# ---- 连接信息：沿用既有 deploy.sh（本脚本不修改它） ----
conf() { sed -nE "s/^$1=\"([^\"]+)\".*/\1/p" "$DEPLOY_SH" | head -1; }
SERVER_USER="$(conf SERVER_USER)";  SERVER_HOST="$(conf SERVER_HOST)"
SERVER_PORT="$(conf SERVER_PORT)";  APP_DIR="$(conf APP_DIR)";  APP_USER="$(conf APP_USER)"
: "${SERVER_USER:?deploy.sh 缺少 SERVER_USER}"; : "${SERVER_HOST:?deploy.sh 缺少 SERVER_HOST}"
: "${SERVER_PORT:?deploy.sh 缺少 SERVER_PORT}"; : "${APP_DIR:?deploy.sh 缺少 APP_DIR}"
: "${APP_USER:?deploy.sh 缺少 APP_USER}"
APP_PORT="$(sed -nE 's/^PORT="?([0-9]+)"?.*/\1/p' "$ROOT/.env" 2>/dev/null | head -1)"
APP_PORT="${APP_PORT:-3456}"
SSH_KEY="${SSH_KEY:-}"
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new -p "$SERVER_PORT")
[[ -n "$SSH_KEY" ]] && SSH_OPTS+=(-i "$SSH_KEY")
SSH_CMD=(ssh "${SSH_OPTS[@]}" "${SERVER_USER}@${SERVER_HOST}")
RSYNC_SSH="ssh ${SSH_OPTS[*]}"

# ---- 只读 SQL / 迁移：用项目依赖 mysql2 直连，凭据仅来自 .env，不打印 ----
run_sql_file() {
  ROOT="$ROOT" SQL_FILE="$1" node --input-type=module - <<'NODE'
import dotenv from 'dotenv';
import { readFile } from 'node:fs/promises';
dotenv.config({ override: true, quiet: true, path: process.env.ROOT + '/.env' });
import mysql from 'mysql2/promise';
const c = await mysql.createConnection({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER, password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME, multipleStatements: true, connectTimeout: 8000,
});
const sql = await readFile(process.env.SQL_FILE, 'utf8');
await c.query(sql);
await c.end();
NODE
}

check_tables() {
  ROOT="$ROOT" node --input-type=module - <<'NODE'
import dotenv from 'dotenv';
dotenv.config({ override: true, quiet: true, path: process.env.ROOT + '/.env' });
import mysql from 'mysql2/promise';
const c = await mysql.createConnection({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER, password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME, connectTimeout: 8000,
});
const names = ['contract_permissions','contracts','contract_invoices',
  'contract_payments','contract_attachments','contract_audit_log'];
const [rows] = await c.query(
  'SELECT TABLE_NAME AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)',
  [names]);
const found = rows.map(r => r.n).sort();
console.log('  合同表基线          : ' + found.length + '/6 ' + found.join(', '));
await c.end();
process.exit(found.length === 6 ? 0 : 1);
NODE
}

# ---- 0. 只读预检 ----
precheck() {
  echo "==> [0] 只读预检（不写生产库、不传文件）"
  bash -n "$0" && echo "  bash -n              : PASS"
  [[ -f "$MIGRATE_SQL" ]] || { echo "  ❌ 缺迁移脚本"; exit 1; }
  local n
  n="$(grep -c '^CREATE TABLE IF NOT EXISTS' "$MIGRATE_SQL")"
  echo "  幂等建表语句         : $n (期望 6)"
  [[ "$n" = "6" ]] || { echo "  ❌ 迁移脚本不是 6 张 IF NOT EXISTS 表"; exit 1; }
  ! grep -qE '^[[:space:]]*(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b' "$MIGRATE_SQL" \
    || { echo "  ❌ 迁移脚本含数据改写语句"; exit 1; }
  grep -q -- '--exclude data/' "$0" || { echo "  ❌ 本脚本缺少 --exclude data/"; exit 1; }
  grep -q 'data/contracts' "$ROOT/scripts/backup.sh" || { echo "  ❌ backup.sh 未纳入附件目录"; exit 1; }
  echo "  本地回归测试"
  (cd "$ROOT" && npm test --silent 2>&1 | tail -12)
  echo "  --- 生产库合同表现状（只读） ---"
  check_tables || echo "  ⚠️  合同表尚未建齐，deploy 阶段会执行幂等迁移"
  if "${SSH_CMD[@]}" 'echo SSH_OK' >/dev/null 2>&1; then
    echo "  SSH                  : OK"
  else
    echo "  SSH                  : ❌ 未授权（设置 SSH_KEY 或配置免密）"
    return 1
  fi
  echo "==> precheck 完成"
}

# ---- 1. DB 迁移（幂等，只建表不迁移文件） ----
migrate() {
  echo "==> [1] DB 迁移：scripts/migrate-contract.sql（可重复执行）"
  run_sql_file "$MIGRATE_SQL"
  echo "  迁移后再核验"
  check_tables
}

# ---- 2. 代码发布 ----
deploy_code() {
  echo "==> [2a] 服务器代码备份"
  "${SSH_CMD[@]}" "mkdir -p /opt/backups && tar czf /opt/backups/workhour-contract-bak-$STAMP.tar.gz -C /opt workhour --exclude=workhour/node_modules 2>/dev/null || true"

  echo "==> [2b] 代码发布（--delete + --exclude data/，保护服务器附件目录）"
  # 与历史发版脚本口径一致：内部迭代/QA/安全评估文档、工作区数据、历史发版脚本不上生产目录。
  rsync -avz --delete \
    --exclude data/ --exclude node_modules --exclude .env --exclude .git --exclude '*.log' \
    --exclude '.workbuddy/' --exclude '.DS_Store' \
    --exclude 'docs/preview/' --exclude 'docs/iteration-*/' \
    --exclude 'docs/qa-*.md' --exclude 'docs/review-*.md' \
    --exclude 'docs/security-scan-assessment-*.md' \
    --exclude 'scripts/deploy/*.key' --exclude 'scripts/deploy/release-2026-*.sh' \
    -e "$RSYNC_SSH" \
    "$ROOT/" "${SERVER_USER}@${SERVER_HOST}:${APP_DIR}/"
  "${SSH_CMD[@]}" "test -f $APP_DIR/package.json && test -f $APP_DIR/server.js" \
    || { echo "  ❌ 发布后入口文件缺失，停止"; exit 1; }
  "${SSH_CMD[@]}" "test -d $APP_DIR/data/contracts && echo '  附件目录            : 保留 OK'" \
    || echo "  附件目录            : 服务器上尚不存在（下一步创建）"

  echo "==> [2c] 安装生产依赖（含 multer）"
  "${SSH_CMD[@]}" "cd $APP_DIR && npm install --omit=dev --no-audit --no-fund"

  echo "==> [2d] 附件目录归属运行用户并重启服务"
  "${SSH_CMD[@]}" "mkdir -p $APP_DIR/data/contracts && chown -R $APP_USER:$APP_USER $APP_DIR/data && systemctl daemon-reload && systemctl restart workhour && systemctl is-active workhour"
  "${SSH_CMD[@]}" "test -f $APP_DIR/.env" || { echo "  ❌ 服务器 .env 缺失"; exit 1; }
  echo "  .env                 : OK（内容不读取、不打印）"
}

# ---- 3. 冒烟 ----
verify() {
  echo "==> [3] HTTP 冒烟（未登录请求，不写业务数据）"
  local base="http://$SERVER_HOST:$APP_PORT"
  for p in "/" "/js/util.js"; do
    printf "  %-40s %s (期望 200)\n" "$p" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$base$p")"
  done
  for p in "/api/contracts/permissions/me" "/api/contracts" "/api/contracts/export"; do
    printf "  %-40s %s (期望 401)\n" "$p" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$base$p")"
  done
  echo "  服务日志（重启后 error）"
  "${SSH_CMD[@]}" "journalctl -u workhour --since '-5 minutes' --no-pager | grep -i error | head -10" || echo "  （无 error）"
  echo "==> verify 完成；上线前置：admin 手工完成合同权限授权后再做业务冒烟"
}

case "$MODE" in
  precheck) precheck ;;
  migrate)  migrate ;;
  deploy)   migrate; deploy_code ;;
  verify)   verify ;;
  all)      precheck; migrate; deploy_code; verify ;;
  *)        echo "用法: $0 {precheck|migrate|deploy|verify|all}" >&2; exit 2 ;;
esac
