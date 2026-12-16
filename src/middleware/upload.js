// 合同附件上传中间件：权限先行、multer diskStorage 临时区、20MB/20 文件/200MB 技术层上限、
// fileFilter 危险类型黑名单、MulterError → ApiError 统一映射。
// 业务上不限制附件份数与格式种类（Q-03：靠多次上传满足）。
import multer from 'multer';
import { mkdir, unlink } from 'node:fs/promises';
import { err, ApiError } from '../utils/http.js';
import { requireContractPerm } from './contractPerm.js';
import {
  CONTRACT_TMP_DIR, MAX_BODY_BYTES, MAX_FILES, MAX_FILE_BYTES,
  isDangerousFile, randomStoredName, requiresFinance,
} from '../utils/contractFile.js';

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    mkdir(CONTRACT_TMP_DIR, { recursive: true })
      .then(() => cb(null, CONTRACT_TMP_DIR), cb);
  },
  filename: (_req, _file, cb) => cb(null, randomStoredName()),
});

const fileFilter = (_req, file, cb) => {
  if (isDangerousFile(file.originalname, file.mimetype)) {
    return cb(err('INVALID_ATTACHMENT', '文件类型存在安全风险，已拒绝上传'));
  }
  cb(null, true);
};

const parse = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: MAX_FILE_BYTES,
    files: MAX_FILES,
    fields: 20,
    parts: MAX_FILES + 20,
    fieldSize: 1024 * 1024,
  },
}).array('files');

/**
 * MulterError / 业务错误统一转 ApiError，交由现有 errorHandler 输出 {error:{...}}。
 * @param {unknown} e
 * @returns {unknown}
 */
export function mapUploadError(e) {
  if (!e) return e;
  if (e instanceof ApiError) return e;
  if (e instanceof multer.MulterError) {
    if (e.code === 'LIMIT_FILE_SIZE') return err('FILE_TOO_LARGE', '单文件不得超过 20MB');
    if (['LIMIT_FILE_COUNT', 'LIMIT_PART_COUNT', 'LIMIT_FIELD_COUNT', 'LIMIT_FIELD_VALUE',
      'LIMIT_FIELD_KEY'].includes(e.code)) {
      return err('PAYLOAD_TOO_LARGE', `单次上传不得超过 ${MAX_FILES} 个文件 / 200MB`);
    }
    return err('INVALID_ATTACHMENT', '上传请求解析失败');
  }
  return e;
}

/** 整体请求体防御：优先 Content-Length，其次 multer 的 fileSize/files 限额（兜底累加）。 */
export function checkUploadSize(req, _res, next) {
  const declared = Number(req.headers && req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return next(err('PAYLOAD_TOO_LARGE', '上传请求体不得超过 200MB'));
  }
  next();
}

/**
 * 权限先行：requireContractPerm('UPLOAD')（admin 短路 / 隐含 VIEW / 零缓存）后再解析 multipart。
 * FINANCE 类别通过 ?category= 前置判定（api.upload 会自动把 FormData 的 category 带到 query），
 * 解析后 service 还会用 req.contractPerm 二次复核，避免 query 与 body 不一致绕过。
 */
export function requireUploadPerm(req, res, next) {
  requireContractPerm('UPLOAD')(req, res, (e) => {
    if (e) return next(e);
    if (requiresFinance(req.query && req.query.category) && !req.contractPerm.finance) {
      return next(err('FORBIDDEN', '无权访问该接口'));
    }
    next();
  });
}

/** 上传解析入口（单一中间件，便于路由按「权限 → multer」顺序注册）。 */
export function parseUpload(req, res, next) {
  checkUploadSize(req, res, (e) => {
    if (e) return next(e);
    parse(req, res, async (parseError) => {
      if (!parseError) return next();
      // 解析期超限 / 黑名单时清掉可能已落盘的部分临时文件，避免 .tmp 残留。
      const partial = Array.isArray(req.files) ? req.files : [];
      for (const f of partial) {
        if (f && f.path) await unlink(f.path).catch(() => {});
      }
      next(mapUploadError(parseError));
    });
  });
}
