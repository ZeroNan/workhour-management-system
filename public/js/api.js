'use strict';
/* 前端 API 层：fetch 封装（同源 Cookie、JSON、401/409 归一化拦截） */
class ApiErr extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

let _onSessionExpired = () => {};

const request = (method, path, body) => fetch(path, {
  method, credentials: 'same-origin',
  headers: body ? { 'Content-Type': 'application/json' } : {},
  body: body ? JSON.stringify(body) : undefined,
}).then(async res => {
  if (res.status === 401) {
    _onSessionExpired();
    throw new ApiErr(401, 'UNAUTHORIZED', '登录已过期');
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const e = data && data.error;
    throw new ApiErr(res.status, e ? e.code : 'UNKNOWN', e ? e.message : `请求失败（HTTP ${res.status}）`);
  }
  return data;
});

/* ---- 合同模块增量 helper：multipart 上传 / 二进制下载（request 与 401 拦截不变） ---- */
/* 上传不设 Content-Type，boundary 由浏览器生成；category 同步到 query 供权限先行判定 FINANCE。 */
const multipartRequest = (path, formData) => fetch(path, {
  method: 'POST', credentials: 'same-origin', body: formData,
}).then(async res => {
  if (res.status === 401) {
    _onSessionExpired();
    throw new ApiErr(401, 'UNAUTHORIZED', '登录已过期');
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const e = data && data.error;
    throw new ApiErr(res.status, e ? e.code : 'UNKNOWN', e ? e.message : `请求失败（HTTP ${res.status}）`);
  }
  return data;
});

const api = {
  get: p => request('GET', p),
  post: (p, b) => request('POST', p, b || {}),
  put: (p, b) => request('PUT', p, b || {}),
  del: p => request('DELETE', p),
  /** 上传 URL helper：把 FormData 的 category 同步到 query，权限中间件先于 multer 判定。 */
  uploadUrl: (p, formData, opts = {}) => {
    const u = new URL(p, window.location.href);
    const fromForm = formData && typeof formData.get === 'function' ? formData.get('category') : null;
    const category = opts.category || (typeof fromForm === 'string' ? fromForm : null);
    if (category && !u.searchParams.has('category')) u.searchParams.set('category', category);
    return u.pathname + u.search;
  },
  upload: (p, formData, opts = {}) => multipartRequest(api.uploadUrl(p, formData, opts), formData),
  /** 下载 URL helper：同源 Cookie 直链（PDF inline 预览 / ?download=1 强制下载）。 */
  downloadUrl: (p, opts = {}) => {
    const u = new URL(p, window.location.href);
    if (opts.download) u.searchParams.set('download', '1');
    return u.pathname + u.search;
  },
  /** 二进制下载：401 仍由 _onSessionExpired 处理；opts.saveAs 可另存为本地文件。 */
  download: async (p, opts = {}) => {
    const res = await fetch(api.downloadUrl(p, opts), { credentials: 'same-origin' });
    if (res.status === 401) {
      _onSessionExpired();
      throw new ApiErr(401, 'UNAUTHORIZED', '登录已过期');
    }
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      const e = data && data.error;
      throw new ApiErr(res.status, e ? e.code : 'UNKNOWN', e ? e.message : `请求失败（HTTP ${res.status}）`);
    }
    const blob = await res.blob();
    if (opts.saveAs) {
      const a = document.createElement('a');
      const href = URL.createObjectURL(blob);
      a.href = href;
      a.download = opts.filename || 'download';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 0);
    }
    return blob;
  },
};

/* 通用 409 冲突处理：提示 + 自动刷新当前视图（P0-8③） */
async function handleConflict(err) {
  toast(err.message || '该记录已被处理或已被修改，请刷新', 'error');
  renderView();
}
