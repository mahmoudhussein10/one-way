// Admin hub — One Way Finance. All admin calls go through /api/admin/*
// endpoints; no direct Supabase calls from the browser, no secrets here.
const $ = (s) => document.querySelector(s);
const loginCard = $('#loginCard');
const dashboard = $('#dashboard');
const dashboardError = $('#dashboardError');
const loginError = $('#loginError');

const escapeHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dateText = (v) => { try { return new Intl.DateTimeFormat('ar-EG', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(v)); } catch { return String(v || ''); } };

const STATUS_LABELS = { new: 'جديد', pending_review: 'قيد المراجعة', contacted: 'تم التواصل', no_answer: 'لا يرد', interested: 'مهتم', qualified: 'مؤهل', not_qualified: 'غير مؤهل', documents_pending: 'بانتظار المستندات', approved: 'مقبول', rejected: 'مرفوض', converted: 'تم التحويل' };
const SCORE_BAND_LABELS = { low: 'منخفض', medium: 'متوسط', high: 'مرتفع' };

let campaigns = [];
let selectedCampaignId = null;
let leads = [];
let leadPagination = { page: 1, per_page: 20, total: 0, total_pages: 1, has_next: false, has_prev: false };
let selectedLeadIds = new Set();
let formFields = [];
let currentLeadDetail = null;

async function api(path, options = {}) {
  const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json', ...(options.headers || {}) }, ...options });
  if (response.status === 401) { showLogin('انتهت جلسة الدخول. اكتب الرمز مرة تانية.'); throw new Error('unauthorized'); }
  const text = await response.text();
  let result = null;
  try { result = text ? JSON.parse(text) : null; } catch { result = null; }
  if (!response.ok) throw new Error(result?.error || 'تعذر تنفيذ الطلب.');
  return { response, result };
}

function showLogin(message) {
  dashboard.hidden = true; loginCard.hidden = false;
  if (message) loginError.textContent = message;
}
function showDashboard() { loginCard.hidden = true; dashboard.hidden = false; }
function fail(error) { dashboardError.textContent = error.message || 'حصل خطأ.'; }
function clearError() { dashboardError.textContent = ''; }

// ------------------------------------------------------------------ nav ---
document.querySelectorAll('.hub-nav button').forEach((btn) => btn.addEventListener('click', () => {
  document.querySelectorAll('.hub-nav button').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  document.querySelectorAll('.hub-section').forEach((s) => { s.hidden = s.id !== `section-${btn.dataset.section}`; });
  clearError();
  if (btn.dataset.section === 'crm') loadLeads(1);
  if (btn.dataset.section === 'settings') loadPrivacy();
}));

// -------------------------------------------------------------- campaigns ---
async function loadCampaigns() {
  const { result } = await api('/api/admin/campaigns');
  campaigns = result.campaigns || [];
  renderCampaigns();
  fillCampaignSelects();
}

function fillCampaignSelects() {
  for (const select of [$('#pageCampaignSelect'), $('#formCampaignSelect'), $('#filterCampaign')]) {
    const keep = select.value;
    select.querySelectorAll('option:not([value=""])').forEach((o) => o.remove());
    for (const c of campaigns) {
      const option = document.createElement('option');
      option.value = c.id; option.textContent = `${c.name} (${c.slug}) — ${c.status}`;
      select.append(option);
    }
    if (keep && campaigns.some((c) => c.id === keep)) select.value = keep;
  }
  if (!selectedCampaignId && campaigns.length) selectedCampaignId = campaigns[0].id;
  if (selectedCampaignId) { $('#pageCampaignSelect').value = selectedCampaignId; $('#formCampaignSelect').value = selectedCampaignId; }
}

function renderCampaigns() {
  const list = $('#campaignList');
  if (!campaigns.length) { list.innerHTML = '<div class="empty-state"><strong>لسه مفيش حملات</strong><span>أنشئ أول حملة من النموذج أعلاه.</span></div>'; return; }
  list.innerHTML = campaigns.map((c) => `<article class="campaign-card">
    <div class="lead-head"><div><h2>${escapeHtml(c.name)}</h2><div class="lead-time">/c/${escapeHtml(c.slug)} — ${escapeHtml(c.platform || 'meta')} — ${escapeHtml(dateText(c.created_at || c.createdAt))}</div></div>
    <span class="badge status-${escapeHtml(c.status)}">${escapeHtml(c.status)}</span></div>
    ${c.status === 'published' ? `<label class="campaign-public-url">رابط الإعلان<input type="url" readonly dir="ltr" aria-label="رابط إعلان ${escapeHtml(c.name)}" value="${escapeHtml(new URL('/c/' + c.slug, window.location.origin).href)}" /></label>` : '<p class="muted small">احفظ وانشر نسخة الصفحة، ثم انشر الحملة لتفعيل رابط الإعلان.</p>'}
    <div class="row-actions">
      <button type="button" class="secondary-button" data-act="select" data-id="${escapeHtml(c.id)}">تعديل الصفحة والنموذج</button>
      <button type="button" class="secondary-button" data-act="duplicate" data-id="${escapeHtml(c.id)}">نسخ</button>
      ${c.status === 'published' ? `<button type="button" class="primary-button" data-act="copy-link" data-id="${escapeHtml(c.id)}">نسخ رابط الإعلان</button>` : ''}
      ${c.status !== 'published' ? `<button type="button" class="secondary-button" data-act="publish" data-id="${escapeHtml(c.id)}">نشر</button>` : ''}
      ${c.status === 'published' ? `<button type="button" class="secondary-button" data-act="pause" data-id="${escapeHtml(c.id)}">إيقاف مؤقت</button>` : ''}
      ${c.status !== 'archived' ? `<button type="button" class="secondary-button" data-act="archive" data-id="${escapeHtml(c.id)}">أرشفة</button>` : ''}
      <a class="secondary-button link-btn" href="/c/${escapeHtml(c.slug)}" target="_blank" rel="noopener">معاينة عامة</a>
    </div>
  </article>`).join('');
  list.querySelectorAll('[data-act]').forEach((btn) => btn.addEventListener('click', async () => {
    clearError();
    const id = btn.dataset.id; const act = btn.dataset.act;
    try {
      if (act === 'copy-link') {
        const field=btn.closest('.campaign-card').querySelector('.campaign-public-url input');
        if (!navigator.clipboard?.writeText) { field.focus();field.select();btn.textContent='انسخ الرابط المحدد';return; }
        try { await navigator.clipboard.writeText(field.value);btn.textContent='تم نسخ الرابط'; }
        catch {field.focus();field.select();btn.textContent='انسخ الرابط المحدد';}
        return;
      }
      if (act === 'select') {
        selectedCampaignId = id;
        $('#pageCampaignSelect').value = id; $('#formCampaignSelect').value = id;
        document.querySelector('[data-section="page"]').click();
        await loadPage(id); await loadForm(id);
        return;
      }
      if (act === 'duplicate') { await api(`/api/admin/campaigns/${id}/duplicate`, { method: 'POST', body: JSON.stringify({}) }); }
      else { await api(`/api/admin/campaigns/${id}/${act}`, { method: 'POST', body: JSON.stringify({}) }); }
      await loadCampaigns();
    } catch (error) { fail(error); }
  }));
}

$('#campaignForm').addEventListener('submit', async (event) => {
  event.preventDefault(); clearError();
  try {
    await api('/api/admin/campaigns', { method: 'POST', body: JSON.stringify({
      name: $('#campaignName').value.trim(),
      slug: $('#campaignSlug').value.trim() || undefined,
      platform: $('#campaignPlatform').value,
      objective: $('#campaignObjective').value.trim() || undefined,
    }) });
    event.target.reset();
    await loadCampaigns();
  } catch (error) { fail(error); }
});

// ------------------------------------------------------------ page builder ---
function pageContentFromForm() {
  return {
    headline: $('#pageHeadline').value.trim(),
    subheadline: $('#pageSubheadline').value.trim(),
    heroImage: $('#pageHeroImage').value.trim(),
    buttonText: $('#pageButtonText').value.trim(),
    text: $('#pageText').value.trim(),
    offer: $('#pageOffer').value.trim(),
    benefits: $('#pageBenefits').value.split('\n').map((s) => s.trim()).filter(Boolean),
    faq: $('#pageFaq').value.split('\n').map((s) => s.trim()).filter(Boolean).map((line) => {
      const [q, a] = line.split('|'); return { q: (q || '').trim(), a: (a || '').trim() };
    }).filter((f) => f.q && f.a),
    colors: { primary: $('#pageColor').value },
    contact: { phone: $('#pageContactPhone').value.trim(), whatsapp: $('#pageContactWhatsapp').value.trim() },
    thankYou: $('#pageThankYou').value.trim(),
  };
}

function fillPageForm(content = {}) {
  $('#pageHeadline').value = content.headline || '';
  $('#pageSubheadline').value = content.subheadline || '';
  $('#pageHeroImage').value = content.heroImage || '';
  $('#pageButtonText').value = content.buttonText || '';
  $('#pageText').value = content.text || '';
  $('#pageOffer').value = typeof content.offer === 'string' ? content.offer : [content.offer?.amount, content.offer?.term].filter(Boolean).join(' — ');
  $('#pageBenefits').value = (content.benefits || []).join('\n');
  $('#pageFaq').value = (content.faq || []).map((f) => `${f.q || f.question || ''} | ${f.a || f.answer || ''}`).join('\n');
  if (content.colors?.primary) $('#pageColor').value = content.colors.primary;
  $('#pageContactPhone').value = content.contact?.phone || '';
  $('#pageContactWhatsapp').value = content.contact?.whatsapp || '';
  $('#pageThankYou').value = content.thankYou || '';
}

async function loadPage(campaignId) {
  const preview=$('#pagePreviewLink');
  preview.href=`/api/admin/preview?campaign=${encodeURIComponent(campaignId || $('#pageCampaignSelect').value)}`;
  preview.hidden=false;
  const id = campaignId || $('#pageCampaignSelect').value;
  if (!id) return;
  selectedCampaignId = id;
  const { result } = await api(`/api/admin/campaigns/${id}/page`);
  fillPageForm(result.page?.content || {});
  $('#pageVersions').innerHTML = (result.versions || []).map((v) => `<div class="version-row"><span>نسخة ${escapeHtml(v.version)} — ${escapeHtml(dateText(v.created_at))}${v.status ? ` — ${v.status === 'published' ? 'منشورة' : 'مسودة'}` : ''}</span>
    <button type="button" class="secondary-button" data-rollback="${escapeHtml(v.version)}">استرجاع</button></div>`).join('') || '<p class="muted">لا توجد نسخ بعد.</p>';
  $('#pageVersions').querySelectorAll('[data-rollback]').forEach((btn) => btn.addEventListener('click', async () => {
    try { await api(`/api/admin/campaigns/${id}/page/versions/${btn.dataset.rollback}/rollback`, { method: 'POST', body: JSON.stringify({}) }); await loadPage(id); }
    catch (error) { fail(error); }
  }));
}

$('#pageCampaignSelect').addEventListener('change', (e) => loadPage(e.target.value).catch(fail));
$('#pageForm').addEventListener('submit', async (event) => {
  event.preventDefault(); clearError();
  try {
    const id = $('#pageCampaignSelect').value;
    await api(`/api/admin/campaigns/${id}/page`, { method: 'PATCH', body: JSON.stringify({ content: pageContentFromForm() }) });
    await loadPage(id);
  } catch (error) { fail(error); }
});

$('#pagePublishBtn').addEventListener('click', async () => {
  clearError();
  try {
    const id = $('#pageCampaignSelect').value;
    if (!id) return;
    await api(`/api/admin/campaigns/${id}/page/publish`, { method: 'POST', body: JSON.stringify({}) });
    await loadPage(id);
  } catch (error) { fail(error); }
});

// ------------------------------------------------------------ form builder ---
function renderFormFields() {
  $('#formFields').innerHTML = formFields.map((f, i) => `<div class="field-row">
    <strong>${escapeHtml(f.label)}</strong><span dir="ltr">${escapeHtml(f.key)}</span><span>${escapeHtml(f.type)}</span>
    <span>${f.required ? 'إجباري' : 'اختياري'}</span>
    ${f.showIf ? `<span>يظهر إذا ${escapeHtml(f.showIf.field)} = ${escapeHtml(f.showIf.equals ?? f.showIf.notEquals ?? '')}</span>` : '<span></span>'}
    <span class="row-actions">
      <button type="button" class="secondary-button" data-move="-1" data-i="${i}" ${i === 0 ? 'disabled' : ''}>↑</button>
      <button type="button" class="secondary-button" data-move="1" data-i="${i}" ${i === formFields.length - 1 ? 'disabled' : ''}>↓</button>
      <button type="button" class="secondary-button" data-remove="${i}">حذف</button>
    </span></div>`).join('') || '<p class="muted">لا توجد حقول بعد — أضف حقلًا أو طبّق النموذج الأصلي.</p>';
  $('#formFields').querySelectorAll('[data-remove]').forEach((b) => b.addEventListener('click', () => { formFields.splice(Number(b.dataset.remove), 1); renderFormFields(); }));
  $('#formFields').querySelectorAll('[data-move]').forEach((b) => b.addEventListener('click', () => {
    const i = Number(b.dataset.i); const j = i + Number(b.dataset.move);
    [formFields[i], formFields[j]] = [formFields[j], formFields[i]]; renderFormFields();
  }));
}

async function loadForm(campaignId) {
  const id = campaignId || $('#formCampaignSelect').value;
  if (!id) return;
  selectedCampaignId = id;
  const { result } = await api(`/api/admin/campaigns/${id}/form`);
  formFields = (result.schema?.fields || []).map(f=>{
    const options=f.options?.length ? f.options : f.optionsBySector ? [...new Set(Object.values(f.optionsBySector).flat().map(o=>typeof o==='object'?o.value:o))] : [];
    const conditions={employmentSector:{field:'workType',equals:'employee'},workplaceType:{field:'workType',equals:'employee'},workplaceTypeOther:{field:'workplaceType',equals:'other'},jobTitle:{field:'workType',equals:'employee'},workDetail:{field:'workType',notEquals:'employee'}};
    return {...f,key:f.key || f.name,type:f.type==='choice'?(options.length?'select':'text'):f.type==='tel'?'phone':f.type,options:options.map(o=>typeof o==='object'?o.value:o),showIf:f.showIf || f.showWhen || (f.name?conditions[f.name]:undefined)};
  });
  renderFormFields();
  $('#formVersions').innerHTML = (result.versions || []).map((v) => `<div class="version-row"><span>نسخة ${escapeHtml(v.version)} — ${escapeHtml(dateText(v.created_at))}</span>
    <button type="button" class="secondary-button" data-rollback="${escapeHtml(v.version)}">استرجاع</button></div>`).join('') || '<p class="muted">لا توجد نسخ بعد.</p>';
  $('#formVersions').querySelectorAll('[data-rollback]').forEach((btn) => btn.addEventListener('click', async () => {
    try { await api(`/api/admin/campaigns/${id}/form/versions/${btn.dataset.rollback}/rollback`, { method: 'POST', body: JSON.stringify({}) }); await loadForm(id); }
    catch (error) { fail(error); }
  }));
}

$('#formCampaignSelect').addEventListener('change', (e) => loadForm(e.target.value).catch(fail));
$('#addFieldForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const field = {
    key: $('#fieldKey').value.trim(), label: $('#fieldLabel').value.trim(),
    type: $('#fieldType').value, required: $('#fieldRequired').checked,
  };
  const options = $('#fieldOptions').value.split(',').map((s) => s.trim()).filter(Boolean);
  if (options.length) field.options = options;
  if ($('#fieldShowIfField').value.trim()) field.showIf = { field: $('#fieldShowIfField').value.trim(), equals: $('#fieldShowIfValue').value.trim() };
  if (formFields.some((f) => f.key === field.key)) { fail(new Error(`حقل مكرر: ${field.key}`)); return; }
  formFields.push(field);
  event.target.reset(); $('#fieldRequired').checked = true;
  renderFormFields();
});
$('#applyOriginalTemplate').addEventListener('click', async () => {
  clearError();
  try {
    const id = $('#formCampaignSelect').value;
    await api(`/api/admin/campaigns/${id}/form`, { method: 'PATCH', body: JSON.stringify({ template: 'original' }) });
    await loadForm(id);
  } catch (error) { fail(error); }
});
$('#saveFormBtn').addEventListener('click', async () => {
  clearError();
  try {
    const id = $('#formCampaignSelect').value;
    await api(`/api/admin/campaigns/${id}/form`, { method: 'PATCH', body: JSON.stringify({ fields: formFields }) });
    await loadForm(id);
  } catch (error) { fail(error); }
});

// --------------------------------------------------------------------- CRM ---
function leadFiltersQuery() {
  const q = new URLSearchParams();
  if ($('#filterSearch').value.trim()) q.set('q',$('#filterSearch').value.trim());
  if ($('#filterAnswerKey').value.trim()) {q.set('answer_key',$('#filterAnswerKey').value.trim());q.set('answer_value',$('#filterAnswerValue').value.trim());}
  if ($('#filterCampaign').value) q.set('campaign', $('#filterCampaign').value);
  if ($('#filterStatus').value) q.set('status', $('#filterStatus').value);
  if ($('#filterAssignee').value.trim()) q.set('assignee', $('#filterAssignee').value.trim());
  if ($('#filterScoreMin').value) q.set('score_min', $('#filterScoreMin').value);
  if ($('#filterFrom').value) q.set('from', $('#filterFrom').value);
  if ($('#filterTo').value) q.set('to', $('#filterTo').value);
  return q.toString();
}

async function loadLeads(page = 1) {
  clearError();
  try {
    const qs = leadFiltersQuery();
    const { result } = await api(`/api/admin/leads?page=${page}&per_page=20${qs ? `&${qs}` : ''}`);
    // Tolerate the legacy local-server shape ({leads: decrypted}) as well.
    leads = (result.leads || []).map((l) => ({ ...l, created_at: l.created_at || l.createdAt }));
    leadPagination = result.pagination || { page: 1, per_page: 20, total: leads.length, total_pages: 1, has_next: false, has_prev: false };
    renderLeads();
  } catch (error) { fail(error); }
}

function renderLeads() {
  $('#leadCount').textContent = String(leadPagination.total ?? leads.length);
  $('#leadPageInfo').textContent = leadPagination.total_pages ? `صفحة ${leadPagination.page} من ${leadPagination.total_pages}` : '';
  $('#pageLabel').textContent = leadPagination.total_pages ? `${leadPagination.page} / ${leadPagination.total_pages}` : '';
  $('#prevPageBtn').disabled = !leadPagination.has_prev;
  $('#nextPageBtn').disabled = !leadPagination.has_next;
  const list = $('#leadList');
  if (!leads.length) {
    list.innerHTML = '';
    const empty = document.querySelector('#emptyTemplate').content.cloneNode(true);
    list.append(empty); return;
  }
  list.innerHTML = leads.map((lead) => `<article class="lead-card">
    <div class="lead-head"><div>
      <h2>${escapeHtml(lead.id)}</h2>
      <div class="lead-time">${escapeHtml(dateText(lead.created_at))} · ${escapeHtml(campaigns.find((c) => c.id === (lead.campaign_id || lead.campaignId))?.name || 'حملة غير محددة')}</div></div>
      <div><span class="badge">${escapeHtml(STATUS_LABELS[lead.status] || lead.status)}</span>
      <span class="badge score-${escapeHtml(lead.score_band || 'low')}">النقاط: ${escapeHtml(lead.score ?? 0)} (${escapeHtml(SCORE_BAND_LABELS[lead.score_band || 'low'])})</span>
      ${lead.duplicate ? '<span class="badge badge-dup">مكرر</span>' : ''}</div></div>
    <div class="lead-fields">
      <div class="lead-field"><span>المسؤول</span><strong>${escapeHtml(lead.assigned_to || '—')}</strong></div>
      <div class="lead-field"><span>موعد المتابعة</span><strong>${lead.follow_up_at ? escapeHtml(dateText(lead.follow_up_at)) : '—'}</strong></div>
    </div>
    <div class="row-actions">
      <label class="check-label"><input type="checkbox" data-select-lead="${escapeHtml(lead.id)}" ${selectedLeadIds.has(lead.id) ? 'checked' : ''} /> تحديد</label>
      <button type="button" class="primary-button" data-open-lead="${escapeHtml(lead.id)}">فتح التفاصيل</button>
      <button type="button" class="copy-button" data-copy-lead="${escapeHtml(lead.id)}">نسخ بيانات العميل</button>
      <textarea data-copy-fallback="${escapeHtml(lead.id)}" aria-label="بيانات العميل للنسخ" rows="5" hidden readonly></textarea>
    </div>
  </article>`).join('');
  list.querySelectorAll('[data-select-lead]').forEach((cb) => cb.addEventListener('change', () => {
    if (cb.checked) selectedLeadIds.add(cb.dataset.selectLead); else selectedLeadIds.delete(cb.dataset.selectLead);
    updateBulkBar();
  }));
  list.querySelectorAll('[data-open-lead]').forEach((b) => b.addEventListener('click', () => openLead(b.dataset.openLead)));
  list.querySelectorAll('[data-copy-lead]').forEach((button) => button.addEventListener('click', async () => {
    clearError();
    button.disabled = true;
    try {
      const { result } = await api(`/api/admin/leads/${encodeURIComponent(button.dataset.copyLead)}`);
      const text = formatCustomerAnswers(result.lead);
      const fallback = button.parentElement.querySelector('[data-copy-fallback]');
      try {
        if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
        await navigator.clipboard.writeText(text);
        fallback.hidden = true;
        button.textContent = 'تم نسخ البيانات';
      } catch {
        fallback.value = text;
        fallback.hidden = false;
        fallback.focus();
        fallback.select();
        button.textContent = 'انسخ النص المحدد';
      }
    } catch (error) { fail(error); }
    finally { button.disabled = false; }
  }));
  updateBulkBar();
}

const answerLabels = {name:'الاسم',phone:'رقم الموبايل',workType:'طبيعة العمل',workDetail:'تفاصيل العمل',workAddress:'عنوان العمل',creditHistory:'سجل السداد حسب إفادة العميل',employmentSector:'قطاع العمل',workplaceType:'نوع جهة العمل',workplaceTypeOther:'نوع جهة العمل الآخر',jobTitle:'المسمى الوظيفي',jobTitleOther:'المسمى الوظيفي الآخر',consent:'الموافقة على استخدام البيانات',analyticsConsent:'الموافقة على القياس الإعلاني'};
const answerPreferred = {workType:'workTypeLabel',creditHistory:'creditHistoryLabel',employmentSector:'employmentSectorLabel',workplaceType:'workplaceTypeLabel',jobTitle:'jobTitleLabel'};
const answerExcluded = new Set(['id','createdAt','screening','consentAt',...Object.values(answerPreferred)]);
function answerRows(answers) {
  return Object.entries(answers || {}).filter(([key, value]) => !answerExcluded.has(key) && value != null && value !== '').map(([key, raw]) => {
    const value = answers[answerPreferred[key]] || raw;
    return {key, label:answerLabels[key] || key, value:typeof value === 'boolean' ? (value ? 'نعم' : 'لا') : typeof value === 'object' ? JSON.stringify(value) : String(value)};
  });
}
function formatCustomerAnswers(lead) {
  const lines = [`رقم الطلب: ${lead.id || '—'}`];
  for (const row of answerRows(lead?.answers)) lines.push(`${row.label}: ${row.value}`);
  return lines.join('\n');
}
function answerSection(title, rows) {
  if (!rows.length) return '';
  return `<section class="answer-section"><h3>${escapeHtml(title)}</h3><div class="answer-grid">${rows.map((row) => `<div class="answer-item"><span>${escapeHtml(row.label)}</span><strong ${row.key === 'phone' ? 'dir="ltr"' : ''}>${escapeHtml(row.value)}</strong></div>`).join('')}</div></section>`;
}

function updateBulkBar() {
  const bar = $('#bulkBar');
  bar.hidden = selectedLeadIds.size === 0;
  $('#bulkCount').textContent = `تم تحديد ${selectedLeadIds.size} طلب`;
}

$('#leadFilters').addEventListener('submit', (e) => { e.preventDefault(); selectedLeadIds.clear(); loadLeads(1); });
$('#prevPageBtn').addEventListener('click', () => { if (leadPagination.has_prev) loadLeads(leadPagination.page - 1); });
$('#nextPageBtn').addEventListener('click', () => { if (leadPagination.has_next) loadLeads(leadPagination.page + 1); });
$('#exportCsvBtn').addEventListener('click', async () => {
  clearError();
  try {
    const qs = leadFiltersQuery();
    const exportQuery=new URLSearchParams(qs);
    if ($('#exportAnswers').checked) exportQuery.set('include_answers','true');
    const response = await fetch(`/api/admin/leads/export.csv?${exportQuery}`, { credentials: 'same-origin' });
    if (response.status === 401) { showLogin(); return; }
    if (!response.ok) throw new Error('تعذر التصدير.');
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'leads-export.csv'; a.click();
    URL.revokeObjectURL(url);
  } catch (error) { fail(error); }
});
$('#bulkApplyBtn').addEventListener('click', async () => {
  clearError();
  try {
    const action = {};
    if ($('#bulkStatus').value) action.status = $('#bulkStatus').value;
    if ($('#bulkAssignee').value.trim()) action.assigned_to = $('#bulkAssignee').value.trim();
    if ($('#bulkTag').value.trim()) action.tag = $('#bulkTag').value.trim();
    if (!Object.keys(action).length) throw new Error('اختر الإجراء الجماعي أولًا.');
    await api('/api/admin/leads/bulk', { method: 'POST', body: JSON.stringify({ ids: [...selectedLeadIds], action }) });
    selectedLeadIds.clear();
    await loadLeads(leadPagination.page);
  } catch (error) { fail(error); }
});

$('#closeLeadDetail').addEventListener('click', () => { $('#leadDetailCard').hidden = true; $('#leadList').scrollIntoView({behavior:'smooth'}); });

// Lead detail (single-lead decrypt — answers appear only here, never in bulk).
async function openLead(id) {
  clearError();
  try {
    const { result } = await api(`/api/admin/leads/${encodeURIComponent(id)}`);
    currentLeadDetail = result;
    const lead = result.lead;
    const answers = lead.answers || {};
    const phone = answers.phone || '';
    const waPhone = phone.replace(/^\+?20/, '').replace(/^0/, '');
    const rows = answerRows(answers);
    const contactKeys = ['name','phone'];
    const workKeys = ['workType','workDetail','workAddress','employmentSector','workplaceType','workplaceTypeOther','jobTitle','jobTitleOther'];
    const contactRows = rows.filter((row) => contactKeys.includes(row.key));
    const workRows = rows.filter((row) => workKeys.includes(row.key));
    const otherRows = rows.filter((row) => !contactKeys.includes(row.key) && !workKeys.includes(row.key));
    $('#leadDetailId').textContent = lead.id;
    $('#leadDetail').innerHTML = `
      ${result.duplicates?.isDuplicate ? '<p class="dup-banner">هذا الطلب مكرر: نفس رقم الموبايل ظهر في نفس الحملة من قبل.</p>' : ''}
      ${(result.alsoAppliedVia || []).length ? `<p class="dup-banner">هذا العميل قدّم أيضًا عبر حملة أخرى: ${result.alsoAppliedVia.map((x) => escapeHtml(x.campaignName || x.campaignId)).join('، ')}</p>` : ''}
      <div class="detail-overview"><span class="badge">${escapeHtml(STATUS_LABELS[lead.status] || lead.status || 'جديد')}</span><span>تاريخ الطلب: ${escapeHtml((lead.created_at || lead.createdAt) ? dateText(lead.created_at || lead.createdAt) : '—')}</span></div>
      <p class="screening-note">النقاط لترتيب الطلبات فقط. سجل السداد بحسب إفادة العميل؛ لم يتم إجراء استعلام ائتماني أو اتخاذ قرار تمويل آلي.</p>
      <div class="row-actions">
        <button type="button" class="copy-button" id="copyDetailBtn">نسخ بيانات العميل</button><textarea id="copyDetailFallback" aria-label="بيانات العميل للنسخ" rows="5" readonly hidden></textarea>
        ${waPhone ? `<a class="secondary-button link-btn" href="https://wa.me/20${escapeHtml(waPhone)}" target="_blank" rel="noopener">واتساب</a>` : ''}
        ${phone ? `<a class="secondary-button link-btn" href="tel:${escapeHtml(phone)}" dir="ltr">اتصال</a>` : ''}
      </div>
      ${answerSection('بيانات التواصل', contactRows)}
      ${answerSection('بيانات العمل', workRows)}
      ${answerSection('باقي بيانات الطلب', otherRows)}
      <h3>متابعة الطلب</h3>
      <form id="leadUpdateForm" class="form-grid">
        <label>الحالة<select id="leadStatus">${Object.entries(STATUS_LABELS).map(([v, l]) => `<option value="${v}" ${v === lead.status ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label>المسؤول (معرّف)<input id="leadAssignee" value="${escapeHtml(lead.assigned_to || '')}" dir="ltr" /></label>
        <label>موعد المتابعة<input id="leadFollowUp" type="datetime-local" value="${lead.follow_up_at ? escapeHtml(lead.follow_up_at.slice(0, 16)) : ''}" /></label>
        <button class="primary-button" type="submit">حفظ التغييرات</button>
      </form>
      <h3>أسباب النقاط</h3>
      <ul class="checklist">${(lead.score_reasons || []).map((r) => `<li>${escapeHtml(r.code)}: ${escapeHtml(r.points)} — ${escapeHtml(r.explanation || '')}</li>`).join('') || '<li>لا توجد أسباب مسجلة.</li>'}</ul>
      <h3>السجل</h3>
      <ul class="checklist">${(result.events || []).map((e) => `<li>${escapeHtml(e.type)} — ${escapeHtml(dateText(e.created_at))}</li>`).join('') || '<li>لا يوجد سجل بعد.</li>'}</ul>
      <h3>الملاحظات</h3>
      <ul class="checklist">${(result.notes || []).map((n) => `<li>${escapeHtml(n.body)} — ${escapeHtml(dateText(n.created_at))}</li>`).join('') || '<li>لا توجد ملاحظات.</li>'}</ul>
      <form id="leadNoteForm" class="form-grid"><label>ملاحظة جديدة<textarea id="leadNoteBody" rows="2" required></textarea></label><button class="secondary-button" type="submit">إضافة ملاحظة</button></form>
      <h3>الوسوم</h3>
      <p>${(result.tags || []).map((t) => `<span class="badge">${escapeHtml(t)}</span>`).join(' ') || 'لا توجد وسوم.'}</p>
      <form id="leadTagForm" class="form-grid"><label>وسم جديد<input id="leadTagInput" required maxlength="50" /></label><button class="secondary-button" type="submit">إضافة وسم</button></form>`;
    $('#leadDetailCard').hidden = false;
    $('#leadDetailCard').scrollIntoView({ behavior: 'smooth' });
    $('#copyDetailBtn').addEventListener('click', async (event) => {
      const button = event.currentTarget, fallback = $('#copyDetailFallback'), text = formatCustomerAnswers(lead);
      try { if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable'); await navigator.clipboard.writeText(text); fallback.hidden = true; button.textContent = 'تم نسخ البيانات'; }
      catch { fallback.value = text; fallback.hidden = false; fallback.focus(); fallback.select(); button.textContent = 'انسخ النص المحدد'; }
    });
    $('#leadUpdateForm').addEventListener('submit', async (e) => {
      e.preventDefault(); clearError();
      try {
        await api(`/api/admin/leads/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({
          status: $('#leadStatus').value,
          assigned_to: $('#leadAssignee').value.trim() || null,
          follow_up_at: $('#leadFollowUp').value ? new Date($('#leadFollowUp').value).toISOString() : null,
        }) });
        await openLead(id); await loadLeads(leadPagination.page);
      } catch (error) { fail(error); }
    });
    $('#leadNoteForm').addEventListener('submit', async (e) => {
      e.preventDefault(); clearError();
      try {
        await api(`/api/admin/leads/${encodeURIComponent(id)}/notes`, { method: 'POST', body: JSON.stringify({ body: $('#leadNoteBody').value }) });
        await openLead(id);
      } catch (error) { fail(error); }
    });
    $('#leadTagForm').addEventListener('submit', async (e) => {
      e.preventDefault(); clearError();
      try {
        await api(`/api/admin/leads/${encodeURIComponent(id)}/tags`, { method: 'POST', body: JSON.stringify({ tag: $('#leadTagInput').value }) });
        await openLead(id);
      } catch (error) { fail(error); }
    });
  } catch (error) { fail(error); }
}

// ------------------------------------------------------- privacy settings ---
async function loadPrivacy() {
  try {
    const { result } = await api('/api/admin/settings/privacy');
    const draft = result.draft || {};
    $('#privacyText').value = draft.policyText || '';
    $('#privacyLicensing').value = draft.licensingDisclosure || '';
    $('#privacyContact').value = draft.contactDetails || '';
    $('#privacyRetention').value = draft.retentionPeriod || '';
    $('#privacyClaimsApproved').checked = draft.financingClaimsApproved === true;
    renderChecklist(result.checklist);
  } catch (error) { fail(error); }
}

function renderChecklist(checklist) {
  const items = checklist?.items || [];
  $('#privacyChecklist').innerHTML = items.map((i) => `<li class="${i.present ? 'present' : 'missing'}">${i.present ? '✓' : '✗'} ${escapeHtml(i.label)}</li>`).join('');
}

$('#privacyForm').addEventListener('submit', async (event) => {
  event.preventDefault(); clearError();
  try {
    const { result } = await api('/api/admin/settings/privacy', { method: 'PATCH', body: JSON.stringify({
      policyText: $('#privacyText').value,
      licensingDisclosure: $('#privacyLicensing').value,
      contactDetails: $('#privacyContact').value,
      retentionPeriod: $('#privacyRetention').value,
      financingClaimsApproved: $('#privacyClaimsApproved').checked,
    }) });
    renderChecklist(result.checklist);
  } catch (error) { fail(error); }
});

// ------------------------------------------------------------------- auth ---
$('#loginForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  const token = $('#adminToken').value;
  loginError.textContent = ''; button.disabled = true; button.textContent = 'جارٍ التحقق...';
  try {
    const session = await fetch('/api/admin/session', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
    const sessionResult = await session.json();
    if (!session.ok) throw new Error(sessionResult.error || 'تعذر تسجيل الدخول.');
    $('#adminToken').value = '';
    showDashboard();
    await initHub();
  } catch (error) { loginError.textContent = error.message; }
  finally { button.disabled = false; button.textContent = 'دخول لوحة الإدارة'; }
});

$('#logoutBtn').addEventListener('click', async () => {
  try { await fetch('/api/admin/session', { method: 'DELETE', credentials: 'same-origin' }); }
  finally { leads = []; selectedLeadIds.clear(); showLogin(); }
});

// Fill status selects.
for (const [value, label] of Object.entries(STATUS_LABELS)) {
  const o1 = document.createElement('option'); o1.value = value; o1.textContent = label; $('#filterStatus').append(o1);
  const o2 = document.createElement('option'); o2.value = value; o2.textContent = label; $('#bulkStatus').append(o2);
}

async function initHub() {
  clearError();
  try {
    await loadCampaigns();
    const first = campaigns[0]?.id;
    if (first) { await loadPage(first); await loadForm(first); }
    renderFormFields();
  } catch (error) { fail(error); }
}

// If a session already exists, open the hub directly.
loadCampaigns().then(() => { showDashboard(); return initHub(); }).catch(() => {});
