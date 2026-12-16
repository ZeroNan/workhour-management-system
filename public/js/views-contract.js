'use strict';
/* 合同管理：台账列表（筛选 + 服务端分页 + 全量导出）、详情五 tab、表单/上传弹窗、汇总卡、操作日志。
 * 依赖：util.js / ui.js / api.js；接口契约见 docs/iteration-contract/design-contract.md §4.1~4.6。
 * 约定：筛选参数统一小驼峰、只认白名单；空串（''）统一视作空值，不显示 undefined；
 *       今天取 state.today；所有用户输入渲染用 esc()；权限位仅用于按钮显隐，安全边界在服务端。 */

/** 与服务端唯一筛选构造器 buildContractFilter 完全同名的小驼峰白名单。 */
const CT_FILTER_KEYS = [
  'name', 'contractNo', 'docNo', 'partyA', 'partyB',
  'signDateFrom', 'signDateTo', 'amountMin', 'amountMax',
];
const CT_CATEGORIES = {
  contract_file:   { label: '合同文件',   group: '合同附件',   ref: null },
  contract_draft:  { label: '合同稿',     group: '合同附件',   ref: null },
  contract_scan:   { label: '合同扫描件', group: '合同附件',   ref: null },
  invoice_pdf:     { label: '发票附件',   group: '开票记录附件', ref: 'invoiceId' },
  payment_voucher: { label: '收付款凭证', group: '收付款记录附件', ref: 'paymentId' },
};
const CT_TABS = [
  { k: 'info',        label: '基本信息' },
  { k: 'attachments', label: '合同附件' },
  { k: 'invoices',    label: '开票记录' },
  { k: 'payments',    label: '收付款记录' },
  { k: 'audit',       label: '操作日志' },
];

const contractState = {
  filters: {
    name: '', contractNo: '', docNo: '', partyA: '', partyB: '',
    signDateFrom: '', signDateTo: '', amountMin: '', amountMax: '',
  },
  page: 1, pageSize: 20,
  detailId: null, tab: 'info', logPage: 1, logPageSize: 20,
};

const ctPerm = code => !!(state.contractPerm && state.contractPerm[code]);
/** '' / null / undefined 统一为空串（主理人裁决：'' 作为「未填」表示）。 */
const ctVal = v => (v === undefined || v === null || v === '') ? '' : String(v);
const ctDash = v => ctVal(v) === '' ? '<span class="muted">—</span>' : esc(ctVal(v));
const ctMoney = v => (Number(v) || 0).toFixed(2);
const ctSize = n => {
  const b = Number(n) || 0;
  return b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(2)} MB` : `${(b / 1024).toFixed(1)} KB`;
};
const ctIsPdf = (name, mime) => ctVal(mime).split(';')[0].toLowerCase() === 'application/pdf'
  || ctVal(name).toLowerCase().endsWith('.pdf');
/** 严格日历日（与服务端 isValidDateStr 口径一致）。 */
function ctValidDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(y, m, 0).getDate();
}
/** DECIMAL(14,2) > 0、最多两位、拒绝负数与科学计数。 */
const ctValidAmount = v => /^\d+(\.\d{1,2})?$/.test(v) && Number(v) > 0 && Number(v) <= 999999999999.99;

function ctQs(withPaging) {
  const qs = new URLSearchParams();
  CT_FILTER_KEYS.forEach(k => {
    const v = ctVal(contractState.filters[k]).trim();
    if (v) qs.set(k, v);
  });
  if (withPaging) {
    qs.set('page', String(contractState.page));
    qs.set('pageSize', String(contractState.pageSize));
  }
  return qs.toString() ? '?' + qs.toString() : '';
}

/** 409 乐观锁冲突统一走既有 handleConflict（提示 + 刷新当前视图）。 */
function ctConflict(e) {
  if (e && (e.code === 'STATE_CONFLICT' || e.status === 409)) { handleConflict(e); return true; }
  return false;
}

async function renderContract(main) {
  if (!ctPerm('view')) { main.innerHTML = empty('无权查看合同台账，请联系管理员授权'); return; }
  if (contractState.detailId) await renderContractDetail(main);
  else await renderContractList(main);
}

/* ==================== 台账列表 / 分页 / 导出 ==================== */
async function renderContractList(main) {
  const data = await api.get('/api/contracts' + ctQs(true));
  const f = contractState.filters;
  const items = Array.isArray(data.items) ? data.items : [];
  const total = Number(data.total) || 0;
  const page = Number(data.page) || 1;
  const pageSize = Number(data.pageSize) || 20;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (page > pages) { contractState.page = pages; return renderContractList(main); }
  contractState.page = page;
  contractState.pageSize = pageSize;

  const rows = items.map(c => `
    <tr>
      <td class="left">${esc(ctVal(c.name))}</td>
      <td>${ctDash(c.contractNo)}</td>
      <td>${ctDash(c.docNo)}</td>
      <td class="left">${ctDash(c.partyA)}</td>
      <td class="left">${ctDash(c.partyB)}</td>
      <td>${esc(ctVal(c.signDate))}</td>
      <td>${ctMoney(c.amount)}</td>
      <td>${ctMoney(c.invoicedTotal)}</td>
      <td>${ctMoney(c.paidTotal)}</td>
      <td>${Number(c.attachmentCount) || 0}</td>
      <td><div class="td-acts">
        <button class="btn btn-sm" data-act="ct-detail" data-id="${Number(c.id)}">详情</button>
        ${ctPerm('edit') ? `<button class="btn btn-sm" data-act="ct-edit" data-id="${Number(c.id)}">编辑</button>
        <button class="btn btn-sm btn-danger" data-act="ct-del" data-id="${Number(c.id)}">删除</button>` : ''}
      </div></td>
    </tr>`).join('');

  const filterInput = (key, label, type, extra) => `
    <div class="filter"><label>${esc(label)}</label>
      <input id="ctf-${key}" type="${type}" value="${esc(ctVal(f[key]))}" ${extra || ''}></div>`;

  main.innerHTML = `
    <div class="page-head"><h2>合同管理</h2><span class="muted">共 ${total} 份合同</span></div>
    <div class="card">
      <div class="filters">
        ${filterInput('name', '合同名称', 'text', 'placeholder="模糊匹配"')}
        ${filterInput('contractNo', '合同编号', 'text', 'placeholder="模糊匹配"')}
        ${filterInput('docNo', '公文编号', 'text', 'placeholder="模糊匹配"')}
        ${filterInput('partyA', '甲方', 'text', 'placeholder="模糊匹配"')}
        ${filterInput('partyB', '乙方', 'text', 'placeholder="模糊匹配"')}
        ${filterInput('signDateFrom', '签订日期从', 'date', `max="${esc(state.today)}"`)}
        ${filterInput('signDateTo', '签订日期至', 'date', `max="${esc(state.today)}"`)}
        ${filterInput('amountMin', '金额下限', 'text', 'placeholder="如 1000.00"')}
        ${filterInput('amountMax', '金额上限', 'text', 'placeholder="如 99999.99"')}
        <div class="filter" style="justify-content:flex-end">
          ${ctPerm('edit') ? '<button class="btn btn-primary" id="ct-new">新建合同</button>' : ''}
          <button class="btn" id="ct-export">导出台账</button>
          <button class="btn btn-sm" id="ct-reset">重置</button>
        </div>
      </div>
      ${items.length ? `
      <div class="tbl-wrap"><table class="tbl">
        <thead><tr>
          <th class="left">合同名称</th><th>合同编号</th><th>公文编号</th><th class="left">甲方</th>
          <th class="left">乙方</th><th>签订日期</th><th>合同金额</th><th>已开票</th>
          <th>已收付</th><th>附件数</th><th>操作</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table></div>` : '<div class="empty">暂无符合条件的合同</div>'}
      <div class="pager">
        <span class="pager-info">共 ${total} 条 · 第 ${page} / ${pages} 页</span>
        <button class="btn btn-sm" id="ct-first" ${page <= 1 ? 'disabled' : ''}>首页</button>
        <button class="btn btn-sm" id="ct-prev" ${page <= 1 ? 'disabled' : ''}>上一页</button>
        <select id="ct-pagesize">${[20, 50, 100].map(n => opt(n, `${n} 条/页`, pageSize)).join('')}</select>
        <button class="btn btn-sm" id="ct-next" ${page >= pages ? 'disabled' : ''}>下一页</button>
        <button class="btn btn-sm" id="ct-last" ${page >= pages ? 'disabled' : ''}>末页</button>
      </div>
    </div>`;

  CT_FILTER_KEYS.forEach(k => {
    const el = $('#ctf-' + k);
    if (!el) return;
    const apply = () => { f[k] = el.value; contractState.page = 1; renderView(); };
    el.addEventListener('change', apply);
    el.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); apply(); } });
  });
  $('#ct-reset').onclick = () => {
    CT_FILTER_KEYS.forEach(k => { f[k] = ''; });
    contractState.page = 1; renderView();
  };
  $('#ct-pagesize').onchange = e => {
    contractState.pageSize = Number(e.target.value); contractState.page = 1; renderView();
  };
  const go = p => { contractState.page = p; renderView(); };
  $('#ct-first').onclick = () => go(1);
  $('#ct-prev').onclick = () => go(Math.max(1, page - 1));
  $('#ct-next').onclick = () => go(Math.min(pages, page + 1));
  $('#ct-last').onclick = () => go(pages);
  if ($('#ct-new')) $('#ct-new').onclick = () => ctOpenContractForm(null);
  $('#ct-export').onclick = async () => {
    try { exportContractLedger(await api.get('/api/contracts/export' + ctQs(false))); }
    catch (e) { toast((e && e.message) || '导出失败', 'error'); }
  };
  /* renderView() 复用同一个 #main 节点（render() 才重建），用 onclick 赋值保证幂等，
   * 避免筛选 / 翻页 / 删除后委托监听器逐次累积导致重复弹窗与重复 DELETE。 */
  main.onclick = async e => {
    /* 切到其它视图或详情后残留的处理器立即失效，不消费其它视图的 data-act 点击。 */
    if (state.view !== 'contract' || contractState.detailId) return;
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const c = items.find(x => x.id === id);
    if (!c) return;
    if (btn.dataset.act === 'ct-detail') { contractState.detailId = id; contractState.tab = 'info'; renderView(); }
    else if (btn.dataset.act === 'ct-edit') ctOpenContractForm(c);
    else if (btn.dataset.act === 'ct-del') {
      if (!(await uiConfirm(`确定删除合同「${ctVal(c.name)}」吗？存在关联数据时会被拦截。`))) return;
      try { await api.del(`/api/contracts/${id}`); toast('合同已删除'); renderView(); }
      catch (err) { toast((err && err.message) || '删除失败', 'error'); }
    }
  };
}

/** 导出当前筛选全量：SheetJS vendor 生成 xlsx，缺失降级 CSV+BOM；本期不设行数上限。 */
function exportContractLedger(res) {
  const items = Array.isArray(res.items) ? res.items : [];
  const total = Number(res.total) || 0;
  if (items.length !== total) toast(`导出行数（${items.length}）与筛选总数（${total}）不一致，请重试`, 'error');
  if (items.length > 5000) toast(`本次导出 ${items.length} 行，数据量较大，浏览器可能需要数秒`, 'info');
  const header = ['合同名称', '合同编号', '公文编号', '甲方', '乙方', '签订日期', '开始日期', '结束日期',
    '合同金额', '已开票', '已收付', '附件数', '备注'];
  const matrix = [header].concat(items.map(c => [
    ctVal(c.name), ctVal(c.contractNo), ctVal(c.docNo), ctVal(c.partyA), ctVal(c.partyB),
    ctVal(c.signDate), ctVal(c.startDate), ctVal(c.endDate),
    ctMoney(c.amount), ctMoney(c.invoicedTotal), ctMoney(c.paidTotal),
    Number(c.attachmentCount) || 0, ctVal(c.remark),
  ]));
  const fname = `合同台账_${state.today}`;
  if (typeof XLSX !== 'undefined') {
    try {
      const ws = XLSX.utils.aoa_to_sheet(matrix);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, '合同台账');
      XLSX.writeFile(wb, fname + '.xlsx');
      toast(`导出成功：${fname}.xlsx（${items.length} 行）`);
      return;
    } catch (err) { /* 降级 CSV */ }
  }
  const csv = matrix.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  const href = URL.createObjectURL(blob);
  a.href = href; a.download = fname + '.csv';
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(href);
  toast(`SheetJS 不可用，已降级导出 CSV：${fname}.csv`, 'info');
}

/* ==================== 详情 / 汇总卡 / 五 tab ==================== */
async function renderContractDetail(main) {
  main.onclick = null;   // 列表委托处理器在详情视图不生效，避免残留闭包
  const id = contractState.detailId;
  const [detail, summary] = await Promise.all([
    api.get(`/api/contracts/${id}`),
    api.get(`/api/contracts/${id}/summary`),
  ]);
  const over = Number(summary.invoicedTotal) > Number(summary.amount)
    || Number(summary.paidTotal) > Number(summary.amount);
  const card = (label, value, cls) => `<div class="summary-card ${cls || ''}"><span>${esc(label)}</span><b>${esc(value)}</b></div>`;
  main.innerHTML = `
    <div class="page-head">
      <h2><button class="btn btn-sm" id="ct-back">← 返回台账</button> 合同详情 · ${esc(ctVal(detail.name))}</h2>
      ${ctPerm('edit') ? '<button class="btn btn-sm" id="ct-detail-edit">编辑主数据</button>' : ''}
    </div>
    <div class="summary-cards">
      ${card('合同金额', ctMoney(summary.amount))}
      ${card('已开票', ctMoney(summary.invoicedTotal))}
      ${card('已收付', ctMoney(summary.paidTotal))}
      ${card('开票差额', ctMoney(summary.invoiceDiff))}
      ${card('收付差额', ctMoney(summary.paymentDiff))}
    </div>
    ${over ? '<div class="ct-hint">已开票或已收付金额超出合同金额，仅提示，不拦截保存。</div>' : ''}
    <div class="card">
      <div class="tabbar">${CT_TABS.map(t =>
        `<div class="tab-item ${contractState.tab === t.k ? 'active' : ''}" data-cttab="${t.k}">${t.label}</div>`).join('')}</div>
      <div id="ct-tab-body"></div>
    </div>`;
  $('#ct-back').onclick = () => { contractState.detailId = null; contractState.tab = 'info'; renderView(); };
  if ($('#ct-detail-edit')) $('#ct-detail-edit').onclick = () => ctOpenContractForm(detail);
  $$('[data-cttab]').forEach(el => el.onclick = () => {
    contractState.tab = el.dataset.cttab; contractState.logPage = 1; renderView();
  });
  await ctRenderTab($('#ct-tab-body'), detail, summary);
}

async function ctRenderTab(body, detail, summary) {
  switch (contractState.tab) {
    case 'attachments': await ctRenderAttachmentsTab(body, detail); break;
    case 'invoices':    await ctRenderInvoicesTab(body, detail);    break;
    case 'payments':    await ctRenderPaymentsTab(body, detail);    break;
    case 'audit':       await ctRenderAuditTab(body, detail);       break;
    default:            ctRenderInfoTab(body, detail, summary);     break;
  }
}

function ctRenderInfoTab(body, detail, summary) {
  const row = (k, v) => `<tr><th>${esc(k)}</th><td>${ctDash(v)}</td></tr>`;
  body.innerHTML = `
    <div class="tbl-wrap"><table class="tbl ct-info">
      <tbody>
        ${row('合同名称', detail.name)}${row('合同编号', detail.contractNo)}${row('公文编号', detail.docNo)}
        ${row('甲方', detail.partyA)}${row('乙方', detail.partyB)}
        ${row('合同金额', ctMoney(detail.amount))}
        ${row('签订日期', detail.signDate)}${row('开始日期', detail.startDate)}${row('结束日期', detail.endDate)}
        ${row('已开票', ctMoney(summary.invoicedTotal))}${row('已收付', ctMoney(summary.paidTotal))}
        ${row('有效附件数', detail.attachmentCount)}${row('备注', detail.remark)}
        ${row('创建时间', detail.createdAt)}${row('最后修改', detail.updatedAt)}
      </tbody>
    </table></div>`;
}

async function ctRenderAttachmentsTab(body, detail) {
  const list = await api.get(`/api/contracts/${detail.id}/attachments`);
  const items = Array.isArray(list) ? list : [];
  const groups = Object.keys(CT_CATEGORIES).map(cat => {
    const def = CT_CATEGORIES[cat];
    const rows = items.filter(a => a.category === cat);
    const canUpload = ctPerm('upload') && (!def.ref || ctPerm('finance'));
    return `
      <div class="att-group">
        <div class="att-group-head">
          <h3>${esc(def.group)} · ${esc(def.label)}（${rows.length}）</h3>
          ${canUpload ? `<button class="btn btn-sm" data-ctupload="${cat}">上传</button>` : ''}
        </div>
        ${rows.length ? `<div class="att-list">${rows.map(a => `
          <div class="att-item">
            <span class="att-name" title="${esc(ctVal(a.originalName))}">${esc(ctVal(a.originalName))}</span>
            <span class="muted">${ctSize(a.sizeBytes)} · ${esc(ctVal(a.uploadedAt))}</span>
            <div class="td-acts">
              <button class="btn btn-sm" data-ctview="${Number(a.id)}" data-name="${esc(ctVal(a.originalName))}" data-mime="${esc(ctVal(a.mime))}">${ctIsPdf(a.originalName, a.mime) ? '预览' : '下载'}</button>
              ${ctPerm('upload') ? `<button class="btn btn-sm btn-danger" data-ctattdel="${Number(a.id)}">删除</button>` : ''}
            </div>
          </div>`).join('')}</div>` : '<div class="empty">暂无附件</div>'}
      </div>`;
  }).join('');
  body.innerHTML = `
    <div class="upload-tip">附件份数与格式种类在业务上不受限制（危险类型由服务端拒绝）；单次上传 ≤20 个文件、单文件 ≤20MB，可分多次上传。</div>
    ${groups}`;
  $$('[data-ctupload]').forEach(el => el.onclick = () => ctOpenUpload(detail.id, el.dataset.ctupload));
  $$('[data-ctview]').forEach(el => el.onclick = () =>
    ctDownload(detail.id, Number(el.dataset.ctview), el.dataset.name, el.dataset.mime));
  $$('[data-ctattdel]').forEach(el => el.onclick = async () => {
    if (!(await uiConfirm('确定删除该附件吗？（软删除，文件仍保留在磁盘与备份中）'))) return;
    try {
      await api.del(`/api/contracts/${detail.id}/attachments/${Number(el.dataset.ctattdel)}`);
      toast('附件已删除'); renderView();
    } catch (e) { toast((e && e.message) || '删除失败', 'error'); }
  });
}

function ctDownload(contractId, aid, name, mime) {
  const path = `/api/contracts/${contractId}/attachments/${aid}`;
  if (ctIsPdf(name, mime)) { window.open(api.downloadUrl(path), '_blank'); return; }
  api.download(path, { download: true, saveAs: true, filename: ctVal(name) || 'download' })
    .catch(e => toast((e && e.message) || '下载失败', 'error'));
}

async function ctOpenUpload(contractId, category, defaultRefId) {
  const def = CT_CATEGORIES[category];
  if (!def) return;
  if (!ctPerm('upload') || (def.ref && !ctPerm('finance'))) {
    toast('无权上传该类别附件', 'error'); return;
  }
  let refs = [];
  if (def.ref === 'invoiceId') refs = await api.get(`/api/contracts/${contractId}/invoices`);
  else if (def.ref === 'paymentId') refs = await api.get(`/api/contracts/${contractId}/payments`);
  const catOpts = Object.keys(CT_CATEGORIES)
    .filter(c => !CT_CATEGORIES[c].ref || ctPerm('finance'))
    .map(c => opt(c, CT_CATEGORIES[c].label, category)).join('');
  const refSelect = def.ref ? `
    <div class="fg wide"><label>关联记录 *</label>
      <select id="ctu-ref">${refs.map(r => opt(r.id,
        (def.ref === 'invoiceId' ? `开票 ${ctVal(r.invoiceDate)} · ${ctMoney(r.amount)}` : `收付款 ${ctVal(r.paymentDate)} · ${ctMoney(r.amount)}`),
        defaultRefId || '')).join('')}</select>
      <span class="hint">${refs.length ? '附件必须归属本合同的对应记录' : '尚无记录，请先到对应 tab 新建记录'}</span>
    </div>` : '';
  const m = openModal(`上传附件 · ${def.label}`, `
    <div class="form-grid">
      <div class="fg"><label>附件类别</label><select id="ctu-cat">${catOpts}</select></div>
      <div class="fg wide"><label>选择文件（可多份，单次 ≤20 个）</label>
        <input type="file" id="ctu-files" multiple>
        <span class="hint">单文件 ≤20MB；不限制格式种类，危险类型由服务端拒绝</span></div>
      ${refSelect}
      <div class="fg wide"><span class="ferr" id="ctu-err"></span></div>
    </div>
    <div class="modal-actions">
      <button class="btn" data-close>取消</button>
      <button class="btn btn-primary" id="ctu-save">上传</button>
    </div>`);
  m.querySelector('#ctu-cat').onchange = e => { closeModal(); ctOpenUpload(contractId, e.target.value); };
  m.querySelector('#ctu-save').onclick = async () => {
    const errEl = m.querySelector('#ctu-err');
    errEl.textContent = '';
    const files = Array.from(m.querySelector('#ctu-files').files || []);
    if (!files.length) { errEl.textContent = '请选择至少一个文件'; return; }
    if (files.length > 20) { errEl.textContent = '单次最多上传 20 个文件，请分多次上传'; return; }
    if (files.some(f => f.size > 20 * 1024 * 1024)) { errEl.textContent = '单文件不得超过 20MB'; return; }
    if (files.some(f => f.size === 0)) { errEl.textContent = '空文件不可上传'; return; }
    const cat = m.querySelector('#ctu-cat').value;
    const fd = new FormData();
    fd.append('category', cat);   // api.upload 会自动同步 category 到 query，保证 FINANCE 前置判定
    const refKey = CT_CATEGORIES[cat] && CT_CATEGORIES[cat].ref;
    if (refKey) {
      const sel = m.querySelector('#ctu-ref');
      if (!sel || !sel.value) { errEl.textContent = '请选择关联记录'; return; }
      fd.append(refKey, sel.value);
    }
    files.forEach(f => fd.append('files', f));
    const btn = m.querySelector('#ctu-save');
    btn.disabled = true;
    try {
      const r = await api.upload(`/api/contracts/${contractId}/attachments`, fd);
      toast(`上传成功 ${Array.isArray(r) ? r.length : 0} 份附件`);
      closeModal(); renderView();
    } catch (e) {
      btn.disabled = false;
      errEl.textContent = (e && e.message) || '上传失败';
    }
  };
}

/* ==================== 开票 / 收付款记录 ==================== */
async function ctRenderInvoicesTab(body, detail) {
  const list = await api.get(`/api/contracts/${detail.id}/invoices`);
  const items = Array.isArray(list) ? list : [];
  const can = ctPerm('finance');
  body.innerHTML = `
    <div class="filters" style="justify-content:space-between">
      <span class="muted">共 ${items.length} 条开票记录 · 发票附件非必传</span>
      ${can ? '<button class="btn btn-primary" id="cti-add">新增开票记录</button>' : ''}
    </div>
    ${items.length ? `<div class="tbl-wrap"><table class="tbl">
      <thead><tr><th>开票日期</th><th>金额</th><th class="left">备注</th><th>版本</th><th>操作</th></tr></thead>
      <tbody>${items.map(r => `<tr>
        <td>${esc(ctVal(r.invoiceDate))}</td><td>${ctMoney(r.amount)}</td>
        <td class="left">${ctDash(r.remark)}</td><td>${Number(r.version) || 1}</td>
        <td><div class="td-acts">
          ${can ? `<button class="btn btn-sm" data-cti-edit="${Number(r.id)}">编辑</button>
          <button class="btn btn-sm btn-danger" data-cti-del="${Number(r.id)}">删除</button>` : ''}
          ${ctPerm('upload') && ctPerm('finance') ? `<button class="btn btn-sm" data-cti-att="${Number(r.id)}">上传发票附件</button>` : ''}
        </div></td></tr>`).join('')}</tbody>
    </table></div>` : '<div class="empty">暂无开票记录</div>'}`;
  if ($('#cti-add')) $('#cti-add').onclick = () => ctOpenInvoiceForm(detail.id, null);
  $$('[data-cti-edit]').forEach(el => el.onclick = () =>
    ctOpenInvoiceForm(detail.id, items.find(r => r.id === Number(el.dataset.ctiEdit))));
  $$('[data-cti-att]').forEach(el => el.onclick = () =>
    ctOpenUpload(detail.id, 'invoice_pdf', Number(el.dataset.ctiAtt)));
  $$('[data-cti-del]').forEach(el => el.onclick = async () => {
    if (!(await uiConfirm('确定删除该开票记录吗？（其发票附件将一并软删除）'))) return;
    try {
      await api.del(`/api/contracts/${detail.id}/invoices/${Number(el.dataset.ctiDel)}`);
      toast('开票记录已删除'); renderView();
    } catch (e) { toast((e && e.message) || '删除失败', 'error'); }
  });
}

function ctOpenInvoiceForm(contractId, rec) {
  const isEdit = !!rec;
  const m = openModal(isEdit ? '编辑开票记录' : '新增开票记录', `
    <div class="form-grid">
      <div class="fg"><label>开票日期 *</label>
        <input type="date" id="cti-date" max="${esc(state.today)}" value="${esc(ctVal(rec && rec.invoiceDate))}">
        <span class="ferr" id="cti-date-err"></span></div>
      <div class="fg"><label>金额 *</label>
        <input id="cti-amount" value="${esc(rec ? ctMoney(rec.amount) : '')}" placeholder="如 1000.00">
        <span class="ferr" id="cti-amount-err"></span></div>
      <div class="fg wide"><label>备注</label><textarea id="cti-remark" rows="2">${esc(ctVal(rec && rec.remark))}</textarea></div>
      <div class="fg wide"><span class="hint">发票附件非必传；保存后可多份上传。</span><span class="ferr" id="cti-err"></span></div>
    </div>
    <div class="modal-actions"><button class="btn" data-close>取消</button>
      <button class="btn btn-primary" id="cti-save">保存</button></div>`);
  m.querySelector('#cti-save').onclick = async () => {
    const date = m.querySelector('#cti-date').value.trim();
    const amount = m.querySelector('#cti-amount').value.trim();
    ['#cti-date-err', '#cti-amount-err', '#cti-err'].forEach(s => { m.querySelector(s).textContent = ''; });
    if (!ctValidDate(date) || date > state.today) { m.querySelector('#cti-date-err').textContent = '请填写不晚于今天的合法日期'; return; }
    if (!ctValidAmount(amount)) { m.querySelector('#cti-amount-err').textContent = '金额须 > 0 且最多两位小数'; return; }
    const payload = { invoiceDate: date, amount, remark: m.querySelector('#cti-remark').value.trim() };
    if (isEdit) payload.expectedVersion = Number(rec.version);
    try {
      if (isEdit) await api.put(`/api/contracts/${contractId}/invoices/${rec.id}`, payload);
      else await api.post(`/api/contracts/${contractId}/invoices`, payload);
      closeModal(); toast('开票记录已保存'); renderView();
    } catch (e) {
      if (ctConflict(e)) { closeModal(); return; }
      m.querySelector('#cti-err').textContent = (e && e.message) || '保存失败';
    }
  };
}

async function ctRenderPaymentsTab(body, detail) {
  const list = await api.get(`/api/contracts/${detail.id}/payments`);
  const items = Array.isArray(list) ? list : [];
  const can = ctPerm('finance');
  body.innerHTML = `
    <div class="filters" style="justify-content:space-between">
      <span class="muted">共 ${items.length} 条收付款记录 · 方向与单位可留空</span>
      ${can ? '<button class="btn btn-primary" id="ctp-add">新增收付款记录</button>' : ''}
    </div>
    ${items.length ? `<div class="tbl-wrap"><table class="tbl">
      <thead><tr><th>公文编号</th><th>收付款日期</th><th>金额</th><th class="left">单位</th>
        <th>方向</th><th>财务记账</th><th>标记时间 / 操作人</th><th>版本</th><th>操作</th></tr></thead>
      <tbody>${items.map(r => `<tr>
        <td>${ctDash(r.docNo)}</td><td>${esc(ctVal(r.paymentDate))}</td><td>${ctMoney(r.amount)}</td>
        <td class="left">${ctDash(r.payeeParty)}</td><td>${ctDash(r.direction)}</td>
        <td>${Number(r.handedToFinance) ? '<span class="badge b-ok">已交财务</span>' : '<span class="muted">未标记</span>'}</td>
        <td>${ctDash(r.financeHandedAt)}${ctVal(r.financeHandedBy) ? ` · ${esc(ctVal(r.financeHandedBy))}` : ''}</td>
        <td>${Number(r.version) || 1}</td>
        <td><div class="td-acts">
          ${can ? `<button class="btn btn-sm" data-ctp-edit="${Number(r.id)}">编辑</button>
          <button class="btn btn-sm btn-danger" data-ctp-del="${Number(r.id)}">删除</button>` : ''}
          ${ctPerm('upload') && ctPerm('finance') ? `<button class="btn btn-sm" data-ctp-att="${Number(r.id)}">上传凭证</button>` : ''}
        </div></td></tr>`).join('')}</tbody>
    </table></div>` : '<div class="empty">暂无收付款记录</div>'}`;
  if ($('#ctp-add')) $('#ctp-add').onclick = () => ctOpenPaymentForm(detail, null);
  $$('[data-ctp-edit]').forEach(el => el.onclick = () =>
    ctOpenPaymentForm(detail, items.find(r => r.id === Number(el.dataset.ctpEdit))));
  $$('[data-ctp-att]').forEach(el => el.onclick = () =>
    ctOpenUpload(detail.id, 'payment_voucher', Number(el.dataset.ctpAtt)));
  $$('[data-ctp-del]').forEach(el => el.onclick = async () => {
    if (!(await uiConfirm('确定删除该收付款记录吗？（其凭证附件将一并软删除）'))) return;
    try {
      await api.del(`/api/contracts/${detail.id}/payments/${Number(el.dataset.ctpDel)}`);
      toast('收付款记录已删除'); renderView();
    } catch (e) { toast((e && e.message) || '删除失败', 'error'); }
  });
}

function ctOpenPaymentForm(detail, rec) {
  const isEdit = !!rec;
  const parties = [ctVal(detail.partyA), ctVal(detail.partyB)].filter(v => v);
  const m = openModal(isEdit ? '编辑收付款记录' : '新增收付款记录', `
    <div class="form-grid">
      <div class="fg"><label>公文编号（手填，不自动带出）</label>
        <input id="ctp-docno" value="${esc(ctVal(rec && rec.docNo))}" placeholder="可留空"></div>
      <div class="fg"><label>金额 *</label>
        <input id="ctp-amount" value="${esc(rec ? ctMoney(rec.amount) : '')}" placeholder="如 1000.00">
        <span class="ferr" id="ctp-amount-err"></span></div>
      <div class="fg"><label>收付款单位（可选甲方/乙方或手填，默认不预填）</label>
        <input id="ctp-party" list="ctp-parties" value="${esc(ctVal(rec && rec.payeeParty))}" placeholder="可留空">
        <datalist id="ctp-parties">${parties.map(p => `<option value="${esc(p)}"></option>`).join('')}</datalist></div>
      <div class="fg"><label>方向（可空）</label>
        <select id="ctp-dir">${opt('', '未选择', ctVal(rec && rec.direction))}
          ${opt('收款', '收款', ctVal(rec && rec.direction))}${opt('付款', '付款', ctVal(rec && rec.direction))}</select></div>
      <div class="fg"><label>收付款日期 *</label>
        <input type="date" id="ctp-date" max="${esc(state.today)}" value="${esc(ctVal(rec && rec.paymentDate))}">
        <span class="ferr" id="ctp-date-err"></span></div>
      <div class="fg"><label>交由财务记账</label>
        <label class="dl-switch"><input type="checkbox" id="ctp-finance" ${rec && Number(rec.handedToFinance) ? 'checked' : ''}><span>标记（可改回）</span></label></div>
      <div class="fg wide"><label>备注</label><textarea id="ctp-remark" rows="2">${esc(ctVal(rec && rec.remark))}</textarea></div>
      <div class="fg wide"><span class="ferr" id="ctp-err"></span></div>
    </div>
    <div class="modal-actions"><button class="btn" data-close>取消</button>
      <button class="btn btn-primary" id="ctp-save">保存</button></div>`);
  m.querySelector('#ctp-save').onclick = async () => {
    const date = m.querySelector('#ctp-date').value.trim();
    const amount = m.querySelector('#ctp-amount').value.trim();
    ['#ctp-date-err', '#ctp-amount-err', '#ctp-err'].forEach(s => { m.querySelector(s).textContent = ''; });
    if (!ctValidDate(date) || date > state.today) { m.querySelector('#ctp-date-err').textContent = '请填写不晚于今天的合法日期'; return; }
    if (!ctValidAmount(amount)) { m.querySelector('#ctp-amount-err').textContent = '金额须 > 0 且最多两位小数'; return; }
    const payload = {
      docNo: m.querySelector('#ctp-docno').value.trim(),
      amount,
      payeeParty: m.querySelector('#ctp-party').value.trim(),
      direction: m.querySelector('#ctp-dir').value,
      paymentDate: date,
      handedToFinance: m.querySelector('#ctp-finance').checked ? 1 : 0,
      remark: m.querySelector('#ctp-remark').value.trim(),
    };
    if (isEdit) payload.expectedVersion = Number(rec.version);
    try {
      if (isEdit) await api.put(`/api/contracts/${detail.id}/payments/${rec.id}`, payload);
      else await api.post(`/api/contracts/${detail.id}/payments`, payload);
      closeModal(); toast('收付款记录已保存'); renderView();
    } catch (e) {
      if (ctConflict(e)) { closeModal(); return; }
      m.querySelector('#ctp-err').textContent = (e && e.message) || '保存失败';
    }
  };
}

/* ==================== 操作日志 ==================== */
async function ctRenderAuditTab(body, detail) {
  const r = await api.get(`/api/contracts/${detail.id}/audit-log?page=${contractState.logPage}&pageSize=${contractState.logPageSize}`);
  const items = Array.isArray(r.items) ? r.items : [];
  const total = Number(r.total) || 0;
  const pages = Math.max(1, Math.ceil(total / contractState.logPageSize));
  body.innerHTML = `
    ${items.length ? `<div class="tbl-wrap"><table class="tbl">
      <thead><tr><th>动作</th><th>操作人</th><th>时间</th><th class="left">变更明细</th></tr></thead>
      <tbody>${items.map(l => `<tr>
        <td>${esc(ctVal(l.action))}</td><td>${ctDash(l.actorName)}</td><td>${esc(ctVal(l.actorAt))}</td>
        <td class="left td-content" title="${esc(ctVal(l.detail))}">${ctDash(l.detail)}</td>
      </tr>`).join('')}</tbody>
    </table></div>` : '<div class="empty">暂无操作日志</div>'}
    <div class="pager">
      <span class="pager-info">共 ${total} 条 · 第 ${contractState.logPage} / ${pages} 页</span>
      <button class="btn btn-sm" id="ctl-prev" ${contractState.logPage <= 1 ? 'disabled' : ''}>上一页</button>
      <button class="btn btn-sm" id="ctl-next" ${contractState.logPage >= pages ? 'disabled' : ''}>下一页</button>
    </div>`;
  $('#ctl-prev').onclick = () => { contractState.logPage = Math.max(1, contractState.logPage - 1); renderView(); };
  $('#ctl-next').onclick = () => { contractState.logPage = Math.min(pages, contractState.logPage + 1); renderView(); };
}

/* ==================== 合同主数据表单 ==================== */
function ctOpenContractForm(contract) {
  const isEdit = !!contract;
  const v = k => esc(ctVal(contract && contract[k]));
  const m = openModal(isEdit ? '编辑合同主数据' : '新建合同', `
    <div class="form-grid">
      <div class="fg wide"><label>合同名称 *</label><input id="ctc-name" value="${v('name')}"><span class="ferr" id="ctc-name-err"></span></div>
      <div class="fg"><label>合同编号（可空，填写时唯一）</label><input id="ctc-no" value="${v('contractNo')}"><span class="ferr" id="ctc-no-err"></span></div>
      <div class="fg"><label>公文编号（可空）</label><input id="ctc-docno" value="${v('docNo')}"></div>
      <div class="fg"><label>合同金额 *</label><input id="ctc-amount" value="${esc(contract ? ctMoney(contract.amount) : '')}" placeholder="如 1000.00"><span class="ferr" id="ctc-amount-err"></span></div>
      <div class="fg"><label>甲方 *</label><input id="ctc-partya" value="${v('partyA')}"><span class="ferr" id="ctc-partya-err"></span></div>
      <div class="fg"><label>乙方 *</label><input id="ctc-partyb" value="${v('partyB')}"><span class="ferr" id="ctc-partyb-err"></span></div>
      <div class="fg"><label>签订日期 *</label><input type="date" id="ctc-sign" max="${esc(state.today)}" value="${v('signDate')}"><span class="ferr" id="ctc-sign-err"></span></div>
      <div class="fg"><label>开始日期 *</label><input type="date" id="ctc-start" max="${esc(state.today)}" value="${v('startDate')}"><span class="ferr" id="ctc-start-err"></span></div>
      <div class="fg"><label>结束日期 *</label><input type="date" id="ctc-end" max="${esc(state.today)}" value="${v('endDate')}"><span class="ferr" id="ctc-end-err"></span></div>
      <div class="fg wide"><label>备注</label><textarea id="ctc-remark" rows="2">${v('remark')}</textarea></div>
      <div class="fg wide"><span class="ferr" id="ctc-err"></span></div>
    </div>
    <div class="modal-actions"><button class="btn" data-close>取消</button>
      <button class="btn btn-primary" id="ctc-save">保存</button></div>`);
  m.querySelector('#ctc-save').onclick = async () => {
    const g = id => m.querySelector('#ctc-' + id).value.trim();
    const err = (id, msg) => { m.querySelector('#ctc-' + id + '-err').textContent = msg; };
    ['#ctc-name-err', '#ctc-no-err', '#ctc-amount-err', '#ctc-partya-err', '#ctc-partyb-err',
      '#ctc-sign-err', '#ctc-start-err', '#ctc-end-err', '#ctc-err'].forEach(sel => {
      m.querySelector(sel).textContent = '';
    });
    const payload = {
      name: g('name'), contractNo: g('no'), docNo: g('docno'), amount: g('amount'),
      partyA: g('partya'), partyB: g('partyb'), signDate: g('sign'),
      startDate: g('start'), endDate: g('end'), remark: g('remark'),
    };
    let ok = true;
    if (!payload.name) { err('name', '合同名称不能为空'); ok = false; }
    if (!ctValidAmount(payload.amount)) { err('amount', '金额须 > 0 且最多两位小数'); ok = false; }
    if (!payload.partyA) { err('partya', '甲方不能为空'); ok = false; }
    if (!payload.partyB) { err('partyb', '乙方不能为空'); ok = false; }
    for (const [k, label] of [['sign', '签订日期'], ['start', '开始日期'], ['end', '结束日期']]) {
      if (!ctValidDate(payload[{ sign: 'signDate', start: 'startDate', end: 'endDate' }[k]]) || payload[{ sign: 'signDate', start: 'startDate', end: 'endDate' }[k]] > state.today) {
        err(k, `${label}须为不晚于今天的合法日期`); ok = false;
      }
    }
    if (ctValidDate(payload.startDate) && ctValidDate(payload.endDate) && payload.startDate > payload.endDate) {
      err('end', '结束日期不得早于开始日期'); ok = false;
    }
    if (!ok) return;
    if (isEdit) payload.expectedVersion = Number(contract.expectedVersion || contract.version);
    try {
      if (isEdit) await api.put(`/api/contracts/${contract.id}`, payload);
      else await api.post('/api/contracts', payload);
      closeModal(); toast('合同已保存'); renderView();
    } catch (e) {
      if (ctConflict(e)) { closeModal(); return; }
      if (e && e.code === 'DUPLICATE_CONTRACT_NO') err('no', e.message);
      else m.querySelector('#ctc-err').textContent = (e && e.message) || '保存失败';
    }
  };
}
