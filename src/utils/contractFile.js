// 合同附件文件层工具：危险类型黑名单、随机名与 rel_path、sha256、
// Content-Disposition（RFC 5987）、Content-Type 与预览策略。
// K-09：rel_path 一律服务端生成，原始名只用于展示/下载名，绝不进存储路径。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { err } from './http.js';

/** 项目根 data/contracts 绝对路径（不依赖进程 CWD）。 */
export const CONTRACT_DATA_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'contracts',
);
/** multer 临时落盘区，归位成功后清空。 */
export const CONTRACT_TMP_DIR = path.join(CONTRACT_DATA_DIR, '.tmp');

export const MAX_FILE_BYTES = 20 * 1024 * 1024;   // 单文件 20MB（A-02）
export const MAX_FILES = 20;                       // 单次请求 ≤20 文件（Q-03）
export const MAX_BODY_BYTES = 200 * 1024 * 1024;  // 整体请求体 ≤200MB（Q-03）

/** 5 类附件；requiresFinance 表示上传时需 UPLOAD + FINANCE（K-13、§3.8）。 */
export const CATEGORIES = Object.freeze({
  contract_file: { label: '合同文件', refKey: null, requiresFinance: false },
  contract_draft: { label: '合同稿', refKey: null, requiresFinance: false },
  contract_scan: { label: '合同扫描件', refKey: null, requiresFinance: false },
  invoice_pdf: { label: '发票附件', refKey: 'invoiceId', requiresFinance: true },
  payment_voucher: { label: '收付款凭证', refKey: 'paymentId', requiresFinance: true },
});

export function isKnownCategory(category) {
  return typeof category === 'string' && Object.prototype.hasOwnProperty.call(CATEGORIES, category);
}

export function requiresFinance(category) {
  return isKnownCategory(category) && CATEGORIES[category].requiresFinance;
}

// A-01：不设类别格式白名单，仅保留危险扩展名（可执行 / 脚本 / HTML / SVG / 服务端可执行后缀）。
const DANGEROUS_EXT = new Set([
  '.exe', '.dll', '.so', '.dylib', '.com', '.msi', '.scr', '.pif', '.cpl', '.jar', '.war', '.ear',
  '.class', '.bin', '.apk', '.deb', '.rpm', '.app', '.action', '.hta', '.lnk', '.reg',
  '.bat', '.cmd', '.sh', '.bash', '.zsh', '.ksh', '.csh', '.ps1', '.psm1', '.psd1',
  '.vbs', '.vbe', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.wasm', '.lua', '.pl', '.cgi',
  '.php', '.php3', '.php4', '.php5', '.php7', '.phtml', '.phar', '.asp', '.aspx', '.asa',
  '.jsp', '.jspx', '.jsw', '.py', '.pyc', '.pyo', '.rb', '.go', '.swift',
  '.html', '.htm', '.xhtml', '.shtml', '.xht', '.svg', '.svgz', '.xml', '.xsl', '.xslt', '.xlt',
]);

// MIME 与扩展名双重判定（MIME 只取 ; 前的主体并小写）。
const DANGEROUS_MIME = new Set([
  'text/html', 'application/xhtml+xml', 'image/svg+xml', 'text/xml', 'application/xml',
  'text/javascript', 'application/javascript', 'application/x-javascript', 'text/ecmascript',
  'application/ecmascript', 'text/jscript', 'application/x-sh', 'application/x-csh',
  'application/x-bat', 'application/x-msdownload', 'application/x-msdos-program',
  'application/x-httpd-php', 'text/x-php', 'application/x-jsp', 'application/x-asp',
  'text/x-python', 'text/x-perl', 'text/vbscript', 'application/vnd.ms-htmlhelp',
]);
const DANGEROUS_MIME_PREFIX = ['text/script', 'application/x-executable', 'application/x-ms-'];

/**
 * 危险类型判定：扩展名任一段命中黑名单，或 MIME 命中黑名单即拒。
 * @param {string} originalName 原始文件名（可含路径，仅取末段做判定）
 * @param {string} mime 解析得到的 MIME
 * @returns {boolean}
 */
export function isDangerousFile(originalName, mime) {
  const base = String(originalName || '').split(/[\\/]/).pop().toLowerCase();
  const parts = base.split('.');
  for (let i = 1; i < parts.length; i++) {
    if (DANGEROUS_EXT.has('.' + parts[i])) return true;
  }
  const m = String(mime || '').split(';')[0].trim().toLowerCase();
  if (!m) return false;
  return DANGEROUS_MIME.has(m) || DANGEROUS_MIME_PREFIX.some(prefix => m.startsWith(prefix));
}

/** 清洗原始名：去 CRLF / 控制字符 / 引号 / 路径分隔符，仅用于展示与下载名。 */
export function cleanOriginalName(name) {
  let s = String(name === undefined || name === null ? '' : name);
  s = s.split(/[\\/]/).pop() || '';
  s = s.replace(/[\r\n\t]/g, ' ').replace(/["'`]/g, '').replace(/[\x00-\x1f\x7f]/g, '');
  s = s.trim().slice(0, 255);
  return s || 'file';
}

/** 服务端随机存储名（48 位十六进制，无扩展名，杜绝按后缀嗅探）。 */
export function randomStoredName() {
  return randomBytes(24).toString('hex');
}

/** 相对 data/ 的存储路径：contracts/<contract_id>/<随机名>。 */
export function makeRelPath(contractId, storedName) {
  return `contracts/${Number(contractId)}/${storedName}`;
}

/** rel_path 合法性复核（防目录穿越 / 越权读取任意文件）。 */
export function assertSafeRelPath(relPath) {
  if (!/^contracts\/\d+\/[a-f0-9]{48}$/.test(String(relPath || ''))) {
    throw err('INVALID_ATTACHMENT', '附件存储路径非法');
  }
}

/** rel_path → 服务端绝对路径（先复核，再拼接；不信任任何客户端输入）。 */
export function absFromRelPath(relPath) {
  assertSafeRelPath(relPath);
  return path.join(CONTRACT_DATA_DIR, ...String(relPath).split('/').slice(1));
}

/** 流式计算 sha256（避免整文件读入内存）。 */
export function sha256File(absPath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(absPath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** Content-Disposition：ASCII 回退名 + RFC 5987 filename*（不含 CRLF / 引号）。 */
export function contentDisposition(originalName, inline = false) {
  const clean = cleanOriginalName(originalName);
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const type = inline ? 'inline' : 'attachment';
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}

/** 入库 MIME 归一化；危险/异常 MIME 一律按二进制处理。 */
export function safeMime(mime) {
  const m = String(mime || '').split(';')[0].trim().toLowerCase();
  if (!m || m.length > 100 || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(m)
      || DANGEROUS_MIME.has(m)) return 'application/octet-stream';
  return m;
}

/** PDF 判定：MIME 或已清洗文件名的 .pdf 后缀。 */
export function isPdf(mime, originalName) {
  return safeMime(mime) === 'application/pdf' || cleanOriginalName(originalName).toLowerCase().endsWith('.pdf');
}

/**
 * 预览策略：PDF 默认 inline，其余 attachment；?download=1 强制下载。
 * @returns {{inline: boolean, contentType: string, contentDisposition: string}}
 */
export function downloadHeaders(mime, originalName, forceDownload = false) {
  const inline = !forceDownload && isPdf(mime, originalName);
  return {
    inline,
    contentType: safeMime(mime),
    contentDisposition: contentDisposition(originalName, inline),
  };
}
