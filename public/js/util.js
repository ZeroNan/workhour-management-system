'use strict';
/* 常量与基础工具函数（v1 迁移；today 一律取服务端基准 state.today，禁用本地时钟） */
const $  = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g,
  c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pad = n => String(n).padStart(2, '0');
const todayStr = () => state.today;                          // 唯一日期基准（来自 /api/auth/me）
const curYM = () => state.today.slice(0, 7);
const WEEK = ['日','一','二','三','四','五','六'];
const weekdayOf = ds => WEEK[new Date(ds + 'T00:00:00').getDay()];
const isWeekend = ds => { const w = new Date(ds + 'T00:00:00').getDay(); return w === 0 || w === 6; };
const daysInMonth = ym => { const a = ym.split('-'); return new Date(+a[0], +a[1], 0).getDate(); };
const fmtH = h => String(Math.round(h * 100) / 100);

/* ---------- 工时显示单位（小时 / 人天） ----------
 * 1 人天 = 7 小时。HOURS_PER_DAY 是唯一换算来源，页面里禁止再出现字面量 7。
 * 单位是纯显示偏好：只存 localStorage，不进接口入参——后端始终以「小时」存储与聚合。
 * 换算只做展示，接口返回的数值永远是小时；写库、校验、导出仍按小时口径。 */
const HOURS_PER_DAY = 7;
const UNIT_KEY = 'wtms_unit';
const UNIT_TEXT = { h: 'h', d: '人天' };
/* 会话内兜底：隐私模式（Safari 无痕等）下 localStorage 读写抛异常，写不进去时靠它保证
 * 「点了人天就生效」，否则 setUnit 之后紧跟的 getUnit 又会读回小时，按钮看起来没反应。 */
let unitMemo = null;
/** 当前显示单位：'h' 小时（默认）| 'd' 人天；localStorage 不可用/值非法时回落会话内兜底 */
function getUnit() {
  let stored = null;
  try { stored = localStorage.getItem(UNIT_KEY); } catch (e) { stored = null; }
  const v = stored === 'd' || stored === 'h' ? stored : unitMemo;
  return v === 'd' ? 'd' : 'h';
}
/** 写入显示单位，非法值一律落回 'h'；返回最终生效值 */
function setUnit(u) {
  const v = u === 'd' ? 'd' : 'h';
  unitMemo = v;   /* 先记内存，再尽量持久化：写失败也不影响本次会话生效 */
  try { localStorage.setItem(UNIT_KEY, v); } catch (e) { /* 隐私模式：仅当次会话生效 */ }
  return v;
}
/** 原始小时 → 当前单位数值（人天保留 2 位小数；小时原值不四舍五入，交给 fmtH 控制显示） */
function toUnit(hours, unit) {
  const n = Number(hours) || 0;
  return (unit || getUnit()) === 'd' ? Number((n / HOURS_PER_DAY).toFixed(2)) : n;
}
/** 原始小时 → 当前单位的显示文本（人天固定 2 位小数；小时 ≤2 位且去尾零，与既有 fmtH 一致） */
function fmtUnit(hours, unit) {
  const u = unit || getUnit();
  const n = Number(hours) || 0;
  return u === 'd' ? (n / HOURS_PER_DAY).toFixed(2) : fmtH(n);
}
/** 单位后缀：'h' | '人天'（用于 KPI 小字、图表标题、表头） */
const unitText = unit => UNIT_TEXT[unit || getUnit()] || 'h';

/* ---------- 工时类型字典：全局缓存与下拉 helper ----------
 * 放在 util.js（index.html 首个加载的 js），不新增 js 文件 → index.html 零改动。
 * 缓存只存内存、不落 localStorage：字典由 DBA 低频维护，刷新页面 / 重新登录即取最新。
 * loadWorkTypes 吞掉所有异常并返回 null，绝不 throw —— 否则会冒泡到 app.js 的
 * renderView try/catch 导致整页白屏；依赖字典的区域自行显示可见错误并禁用提交入口。 */
const WORK_TYPE_UNCLASSIFIED = '__unclassified__';
const WORK_TYPE_UNCLASSIFIED_LABEL = '未分类';
let workTypeDict = null;          // null = 未加载 / 加载失败；Array = 加载成功（可能是空数组）
let workTypeDictError = null;     // 最近一次失败的错误对象，供页面显示可见提示
let workTypeDictPromise = null;   // 并发去重：同一时刻只发一个字典请求

/** 字典是否可用：供页面决定下拉 disabled、可见错误、是否追加 workType 查询条件。 */
function workTypeDictReady() { return Array.isArray(workTypeDict); }

/**
 * 加载（或复用）字典；★吞异常，失败返回 null，绝不 throw★。
 * 命中缓存不发请求；并发调用复用同一个 Promise；force=true 强制重新拉取。
 * @param {boolean} [force]
 * @returns {Promise<Array|null>}
 */
async function loadWorkTypes(force = false) {
  if (workTypeDict && !force) return workTypeDict;
  if (workTypeDictPromise) return workTypeDictPromise;
  workTypeDictPromise = api.get('/api/work-types')
    .then(items => {
      workTypeDict = Array.isArray(items) ? items : [];
      workTypeDictError = null;
      return workTypeDict;
    })
    .catch(e => {
      workTypeDict = null;
      workTypeDictError = e;
      return null;
    })
    .finally(() => { workTypeDictPromise = null; });
  return workTypeDictPromise;
}

/** 会话过期 / 登出时清空字典缓存，避免跨账号复用旧字典。 */
function clearWorkTypeCache() {
  workTypeDict = null;
  workTypeDictError = null;
  workTypeDictPromise = null;
}

/** 字典项按「启用优先 → sortOrder → id」排序，返回副本（不改动缓存数组）。 */
function workTypeSortedDict() {
  const items = Array.isArray(workTypeDict) ? workTypeDict.slice() : [];
  return items.sort((a, b) => {
    const ea = a.enabled === false ? 1 : 0;
    const eb = b.enabled === false ? 1 : 0;
    return ea - eb
      || (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0)
      || (Number(a.id) || 0) - (Number(b.id) || 0);
  });
}

/**
 * 4 处筛选下拉（U3/U4/U5/U6）的 option 串：
 * 全部(value '') → 字典项（停用置后并标注「已停用」）→ 未分类（固定最后）。
 * 字典加载失败时返回 disabled 占位，不静默渲染空下拉、不硬编码三项。
 * @param {string} selected 已应用的 workType 值
 * @returns {string} <option> HTML
 */
function workTypeFilterOptions(selected) {
  if (!workTypeDictReady()) {
    return `<option value="" selected disabled>字典加载失败</option>`;
  }
  const parts = [`<option value="" ${String(selected) === '' ? 'selected' : ''}>全部</option>`];
  workTypeSortedDict().forEach(w => {
    const label = w.enabled === false ? `${w.name}（已停用）` : w.name;
    parts.push(opt(w.id, label, selected));
  });
  parts.push(opt(WORK_TYPE_UNCLASSIFIED, WORK_TYPE_UNCLASSIFIED_LABEL, selected));
  return parts.join('');
}

/**
 * 新增表单（U1）/ 编辑弹窗（U2）的 option 串：仅启用项，不含「全部」「未分类」。
 * keepUnclassified=true 时额外首项「未分类（保持原值）」value ''（提交映射为 workTypeId:null）。
 * 字典加载失败时返回 disabled 占位。
 * @param {string} selected 当前选中值（字典 id 字符串或 ''）
 * @param {{keepUnclassified?: boolean}} [opts]
 * @returns {string} <option> HTML
 */
function workTypeFormOptions(selected, opts) {
  const keepUnclassified = !!(opts && opts.keepUnclassified);
  if (!workTypeDictReady()) {
    return `<option value="" selected disabled>字典加载失败</option>`;
  }
  const parts = [];
  if (keepUnclassified) parts.push(opt('', '未分类（保持原值）', selected));
  workTypeSortedDict().filter(w => w.enabled !== false).forEach(w => parts.push(opt(w.id, w.name, selected)));
  return parts.join('');
}

/**
 * 已应用类型值 → 展示文案（项目统计导出「类型」列、汇总表标题等）。
 * ''→「全部」；哨兵→「未分类」；id→字典名（停用项附「已停用」）；缓存缺失时回退「全部」。
 * @param {string} value
 * @returns {string}
 */
function workTypeFilterLabel(value) {
  const v = value == null ? '' : String(value);
  if (v === '') return '全部';
  if (v === WORK_TYPE_UNCLASSIFIED) return WORK_TYPE_UNCLASSIFIED_LABEL;
  const item = workTypeDictReady()
    ? workTypeDict.find(w => String(w.id) === v)
    : null;
  if (!item) return '全部';
  return item.enabled === false ? `${item.name}（已停用）` : item.name;
}

const empty = msg => `<div class="card"><div class="empty">${esc(msg)}</div></div>`;
const opt = (v, l, sel) => `<option value="${esc(v)}" ${String(sel) === String(v) ? 'selected' : ''}>${esc(l)}</option>`;

const ROLE_LABEL = { admin:'系统管理员', pm:'项目负责人', dev:'研发人员' };
const STATUS = {
  draft:     { label:'未提交', cls:'b-draft' },
  submitted: { label:'待审核', cls:'b-sub'   },
  approved:  { label:'已通过', cls:'b-ok'    },
  rejected:  { label:'已退回', cls:'b-rej'   },
};
const badge = st => `<span class="badge ${STATUS[st] ? STATUS[st].cls : ''}">${STATUS[st] ? STATUS[st].label : esc(st)}</span>`;

/* 全局状态：当前用户、当前视图、月度视图选中月份、服务端今天 */
const state = { user:null, view:'fill', month:'', today:'' };

/* 静默清理 v1 localStorage 旧业务数据（Q7：不读取、不迁移） */
try {
  localStorage.removeItem('wtms_data');
  localStorage.removeItem('wtms_session');
} catch (e) { /* 隐私模式下不可用则忽略 */ }

/* 视图刷新统一入口（各 views 文件会重定义/复用；app.js 中定义实际实现） */

/* ---------- 表格列宽拖拽 ----------
 * 在 thead th 上生成拖拽手柄（最后一列除外），拖动调整该列宽度；
 * 宽度按 key 记忆到 localStorage，下次渲染自动恢复。
 * 用法：表格 innerHTML 渲染完成后调用 makeTableResizable(table, '视图-表格唯一标识')。
 */
function setColWidth(table, idx, w) {
  const n = Math.round(parseFloat(w));
  if (!Number.isFinite(n)) return NaN;             // 宽度非法（如非数字字符串）直接忽略
  const px = Math.max(48, n);
  table.querySelectorAll('tr').forEach(tr => {
    const cell = tr.children[idx];
    if (!cell) return;
    cell.style.width = px + 'px';
    if (cell.classList.contains('td-content')) cell.style.maxWidth = px + 'px'; // 解除 280px 截断
  });
  return px;
}

function makeTableResizable(table, key) {
  if (!table) return;
  const ths = Array.from(table.querySelectorAll('thead th'));
  if (ths.length < 2) return;
  const LS = 'wtms_colw_' + key;
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(LS) || '{}') || {}; } catch (e) { saved = {}; }
  ths.forEach((th, i) => {
    if (saved[i]) setColWidth(table, i, saved[i]);       // 恢复记忆宽度
    if (i === ths.length - 1) return;                    // 末列（多为操作列）不加手柄
    const grip = document.createElement('span');
    grip.className = 'col-grip';
    grip.title = '拖动调整列宽';
    grip.addEventListener('mousedown', ev => {
      ev.preventDefault();
      ev.stopPropagation();
      const startX = ev.clientX;
      const startW = th.offsetWidth;
      document.body.classList.add('col-resizing');
      const onMove = e => { th.style.width = setColWidth(table, i, startW + e.clientX - startX) + 'px'; };
      const onUp = () => {
        document.body.classList.remove('col-resizing');
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        saved[i] = th.offsetWidth;
        try { localStorage.setItem(LS, JSON.stringify(saved)); } catch (e) { /* 忽略 */ }
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
    th.appendChild(grip);
  });
}

/* ---------- 全局开关：审核通过后禁止继续填报 ----------
 * 实时读取、零缓存、不落 localStorage，仅体验层使用（月度视图 locked 判定 / 系统设置面板）；
 * 写入侧安全边界始终在服务端。不吞网络异常：api.get 抛错直接传播，由调用方自行决定
 * fail-safe 到开启或显示可见错误；仅对响应结构异常做兜底。 */
/** 实时读取「审核通过后禁止继续填报」全局开关；零缓存、不落 localStorage。仅体验层使用。 */
async function fetchDayLockEnabled() {
  const r = await api.get('/api/system-config/daylock');
  return r && typeof r.dayLockEnabled === 'boolean' ? r.dayLockEnabled : true;
}
