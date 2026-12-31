// Admin hub — One Way Finance. All admin calls go through /api/admin/*
// endpoints; no direct Supabase calls from the browser, no secrets here.
const $ = (s) => document.querySelector(s);
const loginCard = $('#loginCard');
const dashboard = $('#dashboard');
const dashboardError = $('#dashboardError');
const loginError = $('#loginError');

const escapeHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dateText = (v) => { try { return new Intl.DateTimeFormat('ar-EG', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(v)); } catch { return String(v || ''); } };

const STATUS_LABELS = { new: 'جديد', pending_review: 'قيد المراجعة', contacted: 'تم التواصل', no_answer: 'لا يرد', interested: 'مهتم', qualified: 'مناسب مبدئيًا', not_qualified: 'غير مناسب مبدئيًا', documents_pending: 'بانتظار المستندات', approved: 'مقبول', rejected: 'مرفوض', converted: 'تم التحويل' };
const SCORE_BAND_LABELS = { low: 'منخفض', medium: 'متوسط', high: 'مرتفع' };

let campaigns = [];
let selectedCampaignId = null;
let leads = [];
let leadPagination = { page: 1, per_page: 20, total: 0, total_pages: 1, has_next: false, has_prev: false };
let selectedLeadIds = new Set();
let formFields = [];
let leadSummaryData = null;
let searchTimer;
let listVersion = 0;
let appliedFilters = '';
let hasNewRequests = false;
let activeView = 'all';
const loadedLeadRecords = new Map(); // id -> full decrypted lead object (in-memory only)

// Local review state (browser-only, stores ONLY opaque lead IDs & timestamp — no customer PII).
const REVIEW_STORAGE_KEY = 'owf_admin_review_state_v1';
function loadReviewState() {
  try {
    const raw = localStorage.getItem(REVIEW_STORAGE_KEY);
    if (!raw) return { seenIds: [], sentIds: [], lastSeenAt: null };
    const parsed = JSON.parse(raw);
    return {
      seenIds: Array.isArray(parsed.seenIds) ? parsed.seenIds : [],
      sentIds: Array.isArray(parsed.sentIds) ? parsed.sentIds : [],
      lastSeenAt: typeof parsed.lastSeenAt === 'string' ? parsed.lastSeenAt : null,
    };
  } catch {
    return { seenIds: [], sentIds: [], lastSeenAt: null };
  }
}
const reviewState = loadReviewState();
const seenLeadIds = new Set(reviewState.seenIds);
const sentToGroupIds = new Set(reviewState.sentIds);
const lastSeenAt = reviewState.lastSeenAt;

function saveReviewState() {
  try {
    localStorage.setItem(REVIEW_STORAGE_KEY, JSON.stringify({
      seenIds: [...seenLeadIds].slice(-1000),
      sentIds: [...sentToGroupIds].slice(-1000),
      lastSeenAt,
    }));
  } catch { /* ignore storage quota errors */ }
}

function isLeadUnseen(meta) {
  if (!meta?.id) return false;
  if (seenLeadIds.has(meta.id)) return false;
  if (lastSeenAt && meta.created_at) {
    const created = Date.parse(meta.created_at);
    const seen = Date.parse(lastSeenAt);
    if (Number.isFinite(created) && Number.isFinite(seen) && created <= seen) return false;
  }
  return true;
}

function isLeadSentToGroup(id) {
  return sentToGroupIds.has(id);
}

function isLeadReady(meta, answers) {
  return (answers?.creditHistory || meta?.repayment?.key) === 'regular';
}

function markLeadSeen(id) {
  if (!id || seenLeadIds.has(id)) return;
  seenLeadIds.add(id);
  saveReviewState();
  updateVisitTrackerUI();
}

function toggleLeadSent(id, forceValue) {
  if (!id) return false;
  const next = typeof forceValue === 'boolean' ? forceValue : !sentToGroupIds.has(id);
  if (next) {
    sentToGroupIds.add(id);
    seenLeadIds.add(id);
  } else {
    sentToGroupIds.delete(id);
  }
  saveReviewState();
  updateVisitTrackerUI();
  return next;
}

function updateVisitTrackerUI() {
  const unseenInPage = leads.filter(isLeadUnseen).length;
  $('#unseenCountBadge').textContent = String(unseenInPage);
  $('#unseenSummaryText').textContent = 'علامات القراءة والإرسال محفوظة في المتصفح ده فقط.';
  $('#showUnseenOnlyBtn').setAttribute('aria-pressed', String(activeView === 'unseen'));
  $('#localView').value = activeView;
  const filtered = Boolean(appliedFilters) || activeView !== 'all';
  $('#resetInbox').hidden = !filtered;
  $('#resultCaption').hidden = activeView === 'all' && Boolean(leadSummaryData);
  const params = new URLSearchParams(appliedFilters);
  const labels = [];
  for (const [key, id] of [['campaign','filterCampaign'],['status','filterStatus'],['credit','filterCredit']]) {
    if (params.has(key)) labels.push(Array.from($('#'+id).options).find(o => o.value === params.get(key))?.textContent);
  }
  if (activeView !== 'all') labels.push($('#localView').selectedOptions[0].textContent + ' (الصفحة الحالية)');
  if (['from','to','score_min','assignee','answer_key'].some(k=>params.has(k))) labels.push('بحث متقدم');
  $('#activeFilters').hidden = !labels.length;
  $('#activeFilters').textContent = labels.join(' · ');
  $('#exportCsvBtn').disabled = activeView !== 'all';
  $('#exportCsvBtn').textContent = activeView === 'all' ? 'تصدير CSV' : 'اختار كل الطلبات في عرض الصفحة للتصدير';
}

function applyClientViewFilter() {
  const cards = document.querySelectorAll('#leadList [data-lead-card]');
  let visible = 0;
  for (const card of cards) {
    const id = card.dataset.leadCard;
    const meta = leads.find((l) => l.id === id);
    let show = true;
    if (activeView === 'unseen') show = isLeadUnseen(meta) || card.querySelector('.inline-detail')?.hidden === false;
    else if (activeView === 'not_sent') show = !isLeadSentToGroup(id);
    else if (activeView === 'sent') show = isLeadSentToGroup(id);
    if (!show && selectedLeadIds.delete(id)) {
      card.querySelector('[data-select-lead]').checked = false;
      updateBulkBar();
    }
    card.hidden = !show;
    if (show) visible++;
  }
  $('#leadCount').textContent = String(visible);
  if (activeView === 'all' && !leadSummaryData) $('#leadCount').textContent = String(leadPagination.total);
  let emptyNote = $('#clientFilterEmpty');
  if (!visible && cards.length === leads.length && cards.length > 0 && activeView !== 'all') {
    if (!emptyNote) {
      emptyNote = document.createElement('div');
      emptyNote.id = 'clientFilterEmpty';
      emptyNote.className = 'empty-state';
      $('#leadList').append(emptyNote);
    }
    emptyNote.innerHTML = '<strong>مفيش عملاء مطابقين للعرض ده في الصفحة الحالية</strong><span>جرّب مسح الفلاتر أو الانتقال للصفحة التالية.</span>';
  } else if (emptyNote) {
    emptyNote.remove();
  }
}

async function api(path, options = {}) {
  const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json', ...(options.headers || {}) }, ...options });
  if (response.status === 401) { showLogin('انتهت جلسة الدخول. اكتب كلمة المرور مرة تانية.'); throw new Error('unauthorized'); }
  const text = await response.text();
  let result = null;
  try { result = text ? JSON.parse(text) : null; } catch { result = null; }
  if (!response.ok) throw Object.assign(new Error(result?.error || 'تعذر تنفيذ الطلب.'), {status: response.status});
  return { response, result };
}

function showLogin(message) {
  loadedLeadRecords.clear();
  selectedLeadIds.clear();
  updateBulkBar();
  activeView = 'all';
  clearTimeout(searchTimer);
  $('#leadSummary').replaceChildren();
  $('#bulkAssignee').value = $('#bulkTag').value = $('#bulkStatus').value = '';
  listVersion++;
  hasNewRequests = false;
  $('#refreshInbox').textContent = 'تحديث';
  $('#leadList').replaceChildren();
  $('#leadFilters').reset();
  for (const el of document.querySelectorAll('#section-crm details')) el.open = false;
  $('#exportAnswers').checked = false;
  leads = [];
  dashboard.hidden = true; loginCard.hidden = false;
  $('#navLeadCount').hidden = true;
  if (message) loginError.textContent = message;
}
function showDashboard() { loginCard.hidden = true; dashboard.hidden = false; }
function fail(error) { dashboardError.textContent = error.message || 'حصل خطأ.'; }
function clearError() { dashboardError.textContent = ''; }

// ------------------------------------------------------------------ nav ---
document.querySelectorAll('.hub-nav button').forEach((btn) => btn.addEventListener('click', () => {
  const section = btn.dataset.section === 'links' ? 'campaigns' : btn.dataset.section;
  const builder = ['campaigns','page','form'].includes(section);
  $('.builder-nav').hidden = !builder;
  for (const item of document.querySelectorAll('.hub-nav button')) {
    const selected = item.dataset.section === section ||
      (builder && item.dataset.section === 'campaigns') ||
      (section === 'campaigns' && item.dataset.section === 'links');
    item.classList.toggle('active', selected);
    item.setAttribute('aria-pressed', String(selected));
  }
  document.querySelectorAll('.hub-section').forEach(s => { s.hidden = s.id !== 'section-' + section; });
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
      option.value = c.id; option.textContent = select.id === 'filterCampaign' ? c.name : `${c.name} (${c.slug}) — ${c.status}`;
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
    <span class="badge status-${escapeHtml(c.status)}">${escapeHtml(({published:'منشورة',draft:'مسودة',paused:'متوقفة',archived:'مؤرشفة'})[c.status] || c.status)}</span></div>
    ${c.status === 'published' ? `<label class="campaign-public-url">رابط الإعلان<input type="url" readonly dir="ltr" aria-label="رابط إعلان ${escapeHtml(c.name)}" value="${escapeHtml(new URL('/c/' + c.slug, window.location.origin).href)}" /></label>` : '<p class="muted small">احفظ وانشر نسخة الصفحة، ثم انشر الحملة لتفعيل رابط الإعلان.</p>'}
    <div class="row-actions">
      <button type="button" class="secondary-button" data-act="select" data-id="${escapeHtml(c.id)}">تعديل الصفحة والنموذج</button>
      ${c.status === 'published' ? `<button type="button" class="primary-button" data-act="copy-link" data-id="${escapeHtml(c.id)}">نسخ رابط الإعلان</button>` : ''}
      <details class="campaign-tools"><summary>إدارة الحملة</summary>
      <button type="button" class="secondary-button" data-act="duplicate" data-id="${escapeHtml(c.id)}">تكرار الحملة</button>

      ${c.status !== 'published' ? `<button type="button" class="secondary-button" data-act="publish" data-id="${escapeHtml(c.id)}">نشر</button>` : ''}
      ${c.status === 'published' ? `<button type="button" class="secondary-button" data-act="pause" data-id="${escapeHtml(c.id)}">إيقاف مؤقت</button>` : ''}
      ${c.status !== 'archived' ? `<button type="button" class="secondary-button" data-act="archive" data-id="${escapeHtml(c.id)}">أرشفة</button>` : ''}
      </details>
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
let countRequestInFlight = false;
async function refreshLeadCount() {
  if (dashboard.hidden || countRequestInFlight) return;
  countRequestInFlight = true;
  try {
    const response = await fetch('/api/admin/leads?page=1&per_page=1', {credentials:'same-origin',cache:'no-store'});
    if (!response.ok) return;
    const data = await response.json();
    const count = data.pagination?.total;
    if (!dashboard.hidden && Number.isFinite(count)) {
      const previous = $('#navLeadCount').textContent;
      if (!$('#navLeadCount').hidden && count > Number(previous)) {
        hasNewRequests = true;
        $('#refreshInbox').textContent = 'عرض الطلبات الجديدة';
      }
      $('#navLeadCount').textContent = String(count);
      $('#navLeadCount').setAttribute('aria-label', `عدد الطلبات ${count}`);
      $('#navLeadCount').hidden = false;
    }
  } catch { /* keep the last known count if the connection fails */ }
  finally { countRequestInFlight = false; }
}
setInterval(refreshLeadCount, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshLeadCount(); });

function leadFiltersQuery() {
  const q = new URLSearchParams();
  if ($('#filterSearch').value.trim()) q.set('q',$('#filterSearch').value.trim());
  if ($('#filterAnswerKey').value.trim()) {q.set('answer_key',$('#filterAnswerKey').value.trim());q.set('answer_value',$('#filterAnswerValue').value.trim());}
  if ($('#filterCampaign').value) q.set('campaign', $('#filterCampaign').value);
  if ($('#filterStatus').value) q.set('status', $('#filterStatus').value);
  if ($('#filterCredit').value) q.set('credit', $('#filterCredit').value);
  if ($('#filterAssignee').value.trim()) q.set('assignee', $('#filterAssignee').value.trim());
  if ($('#filterScoreMin').value) q.set('score_min', $('#filterScoreMin').value);
  if ($('#filterFrom').value) q.set('from', $('#filterFrom').value);
  if ($('#filterTo').value) q.set('to', $('#filterTo').value);
  return q.toString();
}

async function loadLeads(page = 1) {
  clearTimeout(searchTimer);
  selectedLeadIds.clear();
  updateBulkBar();
  const version = ++listVersion;
  $('#inboxMessage').textContent = 'جارٍ التحميل…';
  clearError();
  try {
    const qs = leadFiltersQuery();
    let result;
    try {
      ({ result } = await api(`/api/admin/leads?page=${page}&per_page=20&summary=1${qs ? `&${qs}` : ''}`));
    } catch (error) {
      // Roles without customer-data access get the metadata-only list.
      if (!/المالك أو المدير/.test(error.message || '')) throw error;
      ({ result } = await api(`/api/admin/leads?page=${page}&per_page=20${qs ? `&${qs}` : ''}`));
    }

    if (version !== listVersion) return;
    appliedFilters = qs;
    if (page === 1 && !qs) {
      hasNewRequests = false;
      $('#refreshInbox').textContent = 'تحديث';
    }
    $('#inboxMessage').textContent = '';
    // Tolerate the legacy local-server shape ({leads: decrypted}) as well.
    leads = (result.leads || []).map((l) => ({ ...l, created_at: l.created_at || l.createdAt }));
    leadPagination = result.pagination || { page: 1, per_page: 20, total: leads.length, total_pages: 1, has_next: false, has_prev: false };
    loadedLeadRecords.clear();
    leadSummaryData = result.summary;
    renderSummary();
    renderLeads();
  } catch (error) {
    if (version === listVersion) $('#inboxMessage').textContent = 'تعذر التحديث. ' + error.message;
  }
}

function renderSummary() {
  const box = $('#leadSummary');
  if (!leadSummaryData) { box.innerHTML = ''; return; }
  const s = leadSummaryData;
  const newCount = s.by_status?.new || 0;
  box.innerHTML = `
    <div class="summary-item"><span>${appliedFilters ? 'نتائج البحث' : 'إجمالي الطلبات'}</span><strong>${escapeHtml(s.total)}</strong></div>
    <div class="summary-item"><span>طلبات اليوم</span><strong>${escapeHtml(s.today)}</strong></div>
    <div class="summary-item"><span>الحالة «جديد»</span><strong>${escapeHtml(newCount)}</strong></div>
    <details class="repayment-info"><summary>سجل السداد</summary>
      <p>حسب إجابات العملاء في النتائج الحالية</p>
      <span>ملتزم بالسداد <b>${escapeHtml(s.regular)}</b></span>
      <span>عنده تأخير <b>${escapeHtml(s.late)}</b></span>
      <span>غير معروف <b>${escapeHtml(s.unknown)}</b></span>
    </details>`;
}

function updateBulkBar() {
  const bar = $('#bulkBar');
  if (!selectedLeadIds.size) {
    bar.querySelector('details').open = false;
    $('#bulkStatus').value = $('#bulkAssignee').value = $('#bulkTag').value = '';
  }
  bar.hidden = selectedLeadIds.size === 0;
  $('#bulkCount').textContent = `تم تحديد ${selectedLeadIds.size} طلب`;
  const fb = $('#bulkCopyFallback');
  if (fb && selectedLeadIds.size === 0) { fb.hidden = true; fb.value = ''; }
}

function formatWhatsappLead(lead, meta) {
  const a = lead?.answers || {};
  const campaign = campaigns.find((c) => c.id === (meta?.campaign_id || meta?.campaignId || lead?.campaign_id));
  const lines = [];
  lines.push(`👤 الاسم: ${a.name || 'غير متاح'}`);
  if (a.phone) lines.push(`📱 الموبايل: ${a.phone}`);
  if (campaign?.name) lines.push(`📢 الحملة: ${campaign.name}`);
  const credit = a.creditHistoryLabel || meta?.repayment?.label;
  if (credit) lines.push(`💳 سجل السداد (إفادة العميل): ${credit}`);
  const workParts = [
    a.workTypeLabel || a.workType,
    a.employmentSectorLabel || a.employmentSector,
    a.workplaceTypeOther || a.workplaceTypeLabel || a.workplaceType,
    a.jobTitleOther || a.jobTitleLabel || a.jobTitle,
    a.workDetail,
  ].filter(Boolean);
  if (workParts.length) lines.push(`💼 العمل: ${workParts.join(' — ')}`);
  if (a.workAddress) lines.push(`📍 العنوان: ${a.workAddress}`);
  // Include any custom campaign form fields automatically.
  const shown = new Set(['name', 'phone', 'creditHistory', 'creditHistoryLabel', 'workType', 'workTypeLabel', 'employmentSector', 'employmentSectorLabel', 'workplaceType', 'workplaceTypeLabel', 'workplaceTypeOther', 'jobTitle', 'jobTitleLabel', 'jobTitleOther', 'workDetail', 'workAddress', 'consent', 'analyticsConsent', 'consentAt', 'id', 'createdAt', 'screening']);
  for (const row of answerRows(a)) {
    if (!shown.has(row.key)) lines.push(`• ${row.label}: ${row.value}`);
  }
  const shortId = String(lead?.id || meta?.id || '').slice(0, 8);
  if (shortId) lines.push(`🆔 رقم الطلب: ${shortId}`);
  return lines.join('\n');
}

async function copyTextSafe(text, button, fallbackEl, doneLabel = 'تم النسخ ✓') {
  const original = button.dataset.origLabel || button.textContent;
  button.dataset.origLabel = original;
  try {
    await navigator.clipboard.writeText(text);
    if (fallbackEl) { fallbackEl.hidden = true; fallbackEl.value = ''; }
    button.textContent = doneLabel;
  } catch {
    if (fallbackEl) {
      fallbackEl.value = text;
      fallbackEl.hidden = false;
      fallbackEl.focus();
      fallbackEl.select();
    }
    button.textContent = 'انسخ النص المحدد';
  }
  setTimeout(() => { button.textContent = original; }, 2200);
}

$('#bulkCopyWaBtn').addEventListener('click', async () => {
  const blocks = [];
  for (const id of selectedLeadIds) {
    const meta = leads.find((l) => l.id === id);
    const full = loadedLeadRecords.get(id);
    if (full) blocks.push(formatWhatsappLead(full, meta));
  }
  if (!blocks.length) { fail(new Error('استنى ثانية لتحميل بيانات العملاء المحددين.')); return; }
  const text = blocks.length > 1
    ? `📋 عدد العملاء: ${blocks.length}\n${'─'.repeat(24)}\n` + blocks.join(`\n${'─'.repeat(24)}\n`)
    : blocks[0];
  await copyTextSafe(text, $('#bulkCopyWaBtn'), $('#bulkCopyFallback'), `تم نسخ ${blocks.length} عميل للواتساب ✓`);
});

$('#bulkMarkSentBtn').addEventListener('click', () => {
  for (const id of selectedLeadIds) {
    toggleLeadSent(id, true);
    const card = leadCardEl(id);
    if (card) reflectCardReviewBadges(card, leads.find((l) => l.id === id));
  }
  applyClientViewFilter();
});

$('#bulkMarkSeenBtn').addEventListener('click', () => {
  for (const id of selectedLeadIds) {
    markLeadSeen(id);
    const card = leadCardEl(id);
    if (card) reflectCardReviewBadges(card, leads.find((l) => l.id === id));
  }
  applyClientViewFilter();
});

$('#bulkClearBtn').addEventListener('click', () => {
  selectedLeadIds.clear();
  for (const cb of document.querySelectorAll('[data-select-lead]')) cb.checked = false;
  updateBulkBar();
});

$('#markAllSeenBtn').addEventListener('click', () => {
  for (const l of leads) {
    const card = leadCardEl(l.id);
    if (card && !card.hidden) seenLeadIds.add(l.id);
  }
  saveReviewState();
  for (const l of leads) {
    const card = leadCardEl(l.id);
    if (card) reflectCardReviewBadges(card, l);
  }
  updateVisitTrackerUI();
  applyClientViewFilter();
});

$('#showUnseenOnlyBtn').addEventListener('click', () => {
  activeView = activeView === 'unseen' ? 'all' : 'unseen';
  updateVisitTrackerUI();
  applyClientViewFilter();
});

$('#selectReadyPageBtn').addEventListener('click', () => {
  let count = 0;
  for (const l of leads) {
    const full = loadedLeadRecords.get(l.id);
    const card = leadCardEl(l.id);
    if (!card || card.hidden) continue;
    if (isLeadReady(l, full?.answers)) {
      selectedLeadIds.add(l.id);
      const cb = card.querySelector('[data-select-lead]');
      if (cb) cb.checked = true;
      count++;
    }
  }
  updateBulkBar();
  if (!count) $('#inboxMessage').textContent = 'مفيش عملاء ملتزمين بالسداد ظاهرين في الصفحة دي.';
});

$('#localView').onchange = event => {
  activeView = event.target.value;
  updateVisitTrackerUI();
  applyClientViewFilter();
};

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


$('#filterSearch').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadLeads(), 450);
});
function closeLeadDetail() {
  for (const el of document.querySelectorAll('.lead-inline-detail:not([hidden])')) {
    el.hidden = true;
    const toggle = el.closest('article').querySelector('[data-open-lead]');
    toggle.textContent = 'تفاصيل الطلب';
    toggle.setAttribute('aria-expanded','false');
  }
}
function leadCardEl(id) {
  return document.querySelector(`[data-lead-card="${CSS.escape(id)}"]`);
}
function expandCard(id) {
  closeLeadDetail();
  const card = leadCardEl(id);
  card.querySelector('.lead-inline-detail').hidden = false;
  const toggle = card.querySelector('[data-open-lead]');
  toggle.textContent = 'إغلاق التفاصيل';
  toggle.setAttribute('aria-expanded','true');
}

function renderLeads() {
  $('#leadCount').textContent = '0';
  $('#leadPageInfo').textContent = leadPagination.total_pages > 1 ? `صفحة ${leadPagination.page} من ${leadPagination.total_pages}` : '';
  $('#pageLabel').textContent = leadPagination.total_pages ? `${leadPagination.page} / ${leadPagination.total_pages}` : '';
  $('#prevPageBtn').disabled = !leadPagination.has_prev;
  $('#nextPageBtn').disabled = !leadPagination.has_next;
  const list = $('#leadList');
  $('.pager').hidden = !leadPagination.has_next && !leadPagination.has_prev;
  updateVisitTrackerUI();
  $('#selectReadyPageBtn').disabled = true;
  $('#markAllSeenBtn').disabled = true;
  if (!leads.length) {
    list.replaceChildren($('#emptyTemplate').content.cloneNode(true));
    if (appliedFilters) list.querySelector('.empty-state').textContent = 'مفيش طلبات مطابقة. جرّب مسح الفلاتر.';
    return;
  }
  list.innerHTML = leads.map(() => '<article class="lead-card">جارٍ تحميل بيانات العميل…</article>').join('');
  const queue = Array.from(list.children, (card, i) => ({card, lead: leads[i]}));
  // Limit concurrent single-record requests and stop when the list changes.
  async function worker() {
    while (queue.length) {
      const {card, lead} = queue.shift();
      if (!card.isConnected || version !== listVersion) break;
      await fillCard(card, lead);
    }
  }
  const version = listVersion;
  Promise.all(Array.from({length: 4}, worker)).then(() => {
    if (version !== listVersion) return;
    $('#selectReadyPageBtn').disabled = false;
    $('#markAllSeenBtn').disabled = false;
    applyClientViewFilter();
  }).catch(fail);
}

const answerLabels = {homeAddress:'عنوان السكن',loanAbove500k:'قرض ظاهر في iScore بأكثر من 500 ألف جنيه',name:'الاسم',phone:'رقم الموبايل',workType:'طبيعة العمل',workDetail:'تفاصيل العمل',workAddress:'عنوان العمل',creditHistory:'سجل السداد حسب إفادة العميل',employmentSector:'قطاع العمل',workplaceType:'نوع جهة العمل',workplaceTypeOther:'نوع جهة العمل الآخر',jobTitle:'المسمى الوظيفي',jobTitleOther:'المسمى الوظيفي الآخر',carOwner:'هل العربية باسمك؟',carModelYear:'موديل العربية',carMakeModel:'نوع العربية وفئتها',carStatus:'حالة العربية (خالصة/حظر بيع)',requestedAmount:'التمويل المطلوب',city:'المحافظة',consent:'الموافقة على استخدام البيانات',analyticsConsent:'الموافقة على القياس الإعلاني'};
const answerPreferred = {workType:'workTypeLabel',creditHistory:'creditHistoryLabel',employmentSector:'employmentSectorLabel',workplaceType:'workplaceTypeLabel',jobTitle:'jobTitleLabel'};
const answerExcluded = new Set(['id','createdAt','screening','consentAt',...Object.values(answerPreferred)]);
function answerRows(answers) {
  return Object.entries(answers || {}).filter(([key, value]) => !answerExcluded.has(key) && value != null && value !== '').map(([key, raw]) => {
    const value = answers[answerPreferred[key]] || raw;
    return {key, label:answerLabels[key] || key, value:typeof value === 'boolean' ? (value ? 'نعم' : 'لا') : typeof value === 'object' ? JSON.stringify(value) : String(value)};
  });
}
function formatCustomerAnswers(lead) {
  const lines = [];
  const order = {name: 0, phone: 1};
  const rows = answerRows(lead.answers).sort((a,b) => (order[a.key] ?? 2) - (order[b.key] ?? 2));
  for (const row of rows) lines.push(`${row.label}: ${row.value}`);
  lines.push(`رقم الطلب: ${lead.id || '—'}`);
  return lines.join('\n');
}
function answerSection(title, rows) {
  if (!rows.length) return '';
  return `<section class="answer-section"><h3>${escapeHtml(title)}</h3><div class="answer-grid">${rows.map((row) => `<div class="answer-item"><span>${escapeHtml(row.label)}</span><strong ${row.key === 'phone' ? 'dir="ltr"' : ''}>${escapeHtml(row.value)}</strong></div>`).join('')}</div></section>`;
}

$('#leadFilters').addEventListener('submit', (e) => { e.preventDefault(); $('#leadFilters details').open = false; selectedLeadIds.clear(); loadLeads(1); });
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
$('#resetInbox').onclick = () => { activeView = 'all'; $('#leadFilters').reset(); $('#leadFilters details').open = false; loadLeads(); };
$('#refreshInbox').onclick = () => {
  if (hasNewRequests) { activeView = 'all'; $('#leadFilters').reset(); }
  refreshLeadCount();
  loadLeads();
};
$('#filterCredit').onchange = $('#filterStatus').onchange = $('#filterCampaign').onchange = () => loadLeads();

function mobileNumber(value) {
  const digits = String(value || '').replace(/[٠-٩]/g, c => c.charCodeAt(0) - 1632).replace(/[\s()-]/g, '');
  const match = digits.match(/^(?:(?:\+|00)?20|0)?(1[0125]\d{8})$/);
  return match ? '20' + match[1] : '';
}

function bindCopy(card, selector, text) {
  const button = card.querySelector(selector);
  if (!button) return;
  const label = button.textContent;
  const fallback = card.querySelector('textarea');
  let timer;
  button.onclick = async () => {
    clearTimeout(timer);
    try {
      await navigator.clipboard.writeText(text);
      fallback.hidden = true;
      fallback.value = '';
      button.textContent = 'تم النسخ ✓';
    } catch {
      fallback.value = text;
      fallback.hidden = false;
      fallback.focus();
      fallback.select();
      button.textContent = 'انسخ النص المحدد';
    }
    timer = setTimeout(() => { button.textContent = label; }, 2200);
  };
}

function reflectCardReviewBadges(card, meta) {
  if (!card || !meta) return;
  const unseen = isLeadUnseen(meta);
  const sent = isLeadSentToGroup(meta.id);
  card.classList.toggle('is-unseen', unseen);
  card.classList.toggle('is-sent', sent);
  const unseenBadge = card.querySelector('[data-badge-unseen]');
  const sentBadge = card.querySelector('[data-badge-sent]');
  const seenBtn = card.querySelector('[data-toggle-seen]');
  const sentBtn = card.querySelector('[data-toggle-sent]');
  if (unseenBadge) unseenBadge.hidden = !unseen;
  if (sentBadge) sentBadge.hidden = !sent;
  if (seenBtn) {
    seenBtn.hidden = !unseen;
    seenBtn.textContent = unseen ? 'علّم كمُشاهد' : 'تمت المشاهدة';
    seenBtn.disabled = !unseen;
  }
  if (sentBtn) {
    sentBtn.textContent = sent ? 'إلغاء علامة الإرسال' : 'تأكيد الإرسال للجروب';
    sentBtn.setAttribute('aria-pressed', String(sent));
  }
}

async function fillCard(card, meta) {
  const path = '/api/admin/leads/' + encodeURIComponent(meta.id);
  let result;
  try {
    ({result} = await api(path));
    if (!result?.lead?.answers) throw new Error();
  } catch (error) {
    if (!card.isConnected) return;
    const hint = error.status === 429 ? 'طلبات كثيرة في وقت قصير. حاول بعد دقيقة.' : 'تعذّر عرض بيانات الطلب.';
    card.innerHTML = `<span role="status">${hint}</span><button type="button" class="secondary-button">إعادة تحميل الطلب</button>`;
    card.querySelector('button').onclick = event => {
      event.currentTarget.disabled = true;
      fillCard(card, meta).catch(fail);
    };
    return;
  }
  if (!card.isConnected) return;
  const lead = result.lead;
  loadedLeadRecords.set(meta.id, lead);
  const a = lead.answers;
  const number = mobileNumber(a.phone);
  const campaign = campaigns.find(c => c.id === (meta.campaign_id || meta.campaignId));
  const rows = answerRows(a);
  const work = new Set(['workType','workDetail','workAddress','employmentSector','workplaceType','workplaceTypeOther','jobTitle','jobTitleOther']);
  const creditLabel = a.creditHistoryLabel || meta.repayment?.label || '';
  const creditTone = meta.repayment?.tone || (creditLabel.includes('ملتزم') ? 'good' : creditLabel.includes('تأخير') ? 'bad' : 'unknown');
  const workSummary = [a.workTypeLabel || a.workType, a.jobTitleOther || a.jobTitleLabel || a.jobTitle || a.workDetail,
    a.loanAbove500k && ('قرض iScore فوق 500 ألف · ' + a.loanAbove500k)].filter(Boolean);
  let status = lead.status || meta.status || 'new';
  const options = Object.entries(STATUS_LABELS).map(([value,label]) =>
    `<option value="${value}">${label}</option>`).join('');
  card.dataset.leadCard = meta.id;
  card.dataset.creditTone = creditTone;
  card.innerHTML = `
    <div class="lead-head">
      <div>
        <h2>${escapeHtml(a.name || 'الاسم غير متاح')}</h2>
        ${a.phone ? `<button type="button" class="number phone-shortcut" dir="ltr" title="نسخ الرقم" aria-label="نسخ رقم ${escapeHtml(a.phone)}">${escapeHtml(a.phone)}</button>` : ''}
        <div class="lead-flags"><span class="review-state"></span>
          <span class="badge badge-unseen" data-badge-unseen hidden>غير مقروء</span>
          <span class="badge badge-sent" data-badge-sent hidden>✓ اتبعت للجروب</span>
          ${creditLabel && creditTone !== 'unknown' ? `<span class="badge badge-credit-${escapeHtml(creditTone)}">${escapeHtml(creditLabel)}</span>` : ''}
          ${result.duplicates?.isDuplicate || meta.duplicate ? '<span class="badge badge-dup">مكرر</span>' : ''}
        </div>
        <div class="lead-time">${escapeHtml(campaign?.name || 'حملة غير محددة')} · ${escapeHtml(dateText(meta.created_at))}</div>
      </div>

    </div>
    <div class="facts">${workSummary.map(x => `<span>${escapeHtml(x)}</span>`).join('')}${a.workAddress ? `<span>📍 ${escapeHtml(a.workAddress)}</span>` : ''}</div>
    <div class="contact-actions">
      <button type="button" class="copy-button copy-wa-primary" data-copy-lead>نسخ البيانات</button>
      ${number ? `<a class="whatsapp link-btn secondary-button" href="https://wa.me/${number}" target="_blank" rel="noopener noreferrer">واتساب</a>
        <a class="secondary-button link-btn" href="tel:+${number}">اتصال</a>` : ''}
      <button type="button" class="primary-button" data-open-lead aria-expanded="false">تفاصيل الطلب</button>
    </div>
    <label class="select-chip"><input type="checkbox" data-select-lead /> تحديد</label>
    <textarea data-copy-fallback aria-label="بيانات العميل للنسخ" rows="6" readonly hidden></textarea>
    <div class="inline-detail lead-inline-detail" hidden>
      <div class="workflow-strip">
        ${a.phone ? '<button type="button" class="secondary-button copy-phone">نسخ الرقم</button>' : ''}
        <button type="button" class="secondary-button wf-btn" data-toggle-sent aria-pressed="false">تأكيد الإرسال للجروب</button>
        <button type="button" class="secondary-button wf-btn" data-toggle-seen>اعتبار الطلب مقروءًا</button>
      </div>
      ${result.alsoAppliedVia?.length ? `<p class="dup-banner">قدّم أيضًا عبر ${result.alsoAppliedVia.map(x => escapeHtml(x.campaignName || x.campaignId)).join('، ')}</p>` : ''}
      ${answerSection('بيانات العمل', rows.filter(r => work.has(r.key)))}
      ${answerSection('باقي إجابات العميل', rows.filter(r => !work.has(r.key) && !['name','phone'].includes(r.key)))}
      <small class="muted">رقم الطلب · ${escapeHtml(lead.id)}</small>
    <div class="review">
      <label>حالة الطلب <select>${options}</select></label>
      <button type="button" class="primary-button" disabled>حفظ الحالة</button>
      <span role="status"></span>
    </div></div>`;
  reflectCardReviewBadges(card, meta);
  bindCopy(card, '.copy-phone', String(a.phone));
  bindCopy(card, '.phone-shortcut', String(a.phone));
  const waBtn = card.querySelector('[data-copy-lead]');
  if (waBtn) {
    const waText = formatWhatsappLead(lead, meta);
    waBtn.onclick = async () => {
      await copyTextSafe(waText, waBtn, card.querySelector('textarea'), 'تم النسخ ✓');
    };
  }
  const seenBtn = card.querySelector('[data-toggle-seen]');
  if (seenBtn) seenBtn.onclick = () => { markLeadSeen(meta.id); reflectCardReviewBadges(card, meta); applyClientViewFilter(); };
  const sentBtn = card.querySelector('[data-toggle-sent]');
  if (sentBtn) sentBtn.onclick = () => { toggleLeadSent(meta.id); reflectCardReviewBadges(card, meta); applyClientViewFilter(); };
  const toggle = card.querySelector('[data-open-lead]');
  const detail = card.querySelector('.inline-detail');
  toggle.onclick = () => {
    if (detail.hidden) {
      expandCard(meta.id);
      markLeadSeen(meta.id);
      reflectCardReviewBadges(card, meta);
    } else {
      closeLeadDetail();
      applyClientViewFilter();
    }
  };
  card.querySelector('[data-select-lead]').onchange = e => {
    if (e.target.checked) selectedLeadIds.add(meta.id);
    else selectedLeadIds.delete(meta.id);
    updateBulkBar();
  };
  const select = card.querySelector('select');
  const save = card.querySelector('.review button');
  const message = card.querySelector('[role=status]');
  const badge = card.querySelector('.review-state');
  function reflectStatus() {
    card.dataset.status = status;
    badge.textContent = STATUS_LABELS[status] || status;
    select.value = status;
    save.disabled = true;
  }
  reflectStatus();
  select.onchange = () => {
    save.disabled = select.value === status;
    message.textContent = save.disabled ? '' : 'لم تُحفظ بعد';
  };
  save.onclick = async () => {
    const next = select.value;
    select.disabled = save.disabled = true;
    message.textContent = 'جارٍ الحفظ…';
    try {
      const {result} = await api(path, {method:'PATCH', body:JSON.stringify({status:next})});
      if (result.lead?.status !== next) throw new Error('تعذّر تأكيد تغيير الحالة.');
      markLeadSeen(meta.id);
      if (card.isConnected && leadSummaryData?.by_status) {
        const counts = leadSummaryData.by_status;
        counts[status] = Math.max(0, (counts[status] || 0) - 1);
        counts[next] = (counts[next] || 0) + 1;
        renderSummary();
      }
      status = next;
      reflectStatus();
      reflectCardReviewBadges(card, meta);
      message.textContent = 'تم الحفظ ✓';
      if (card.isConnected && new URLSearchParams(appliedFilters).has('status')) {
        await loadLeads(leads.length === 1 ? Math.max(1, leadPagination.page - 1) : leadPagination.page);
      }
    } catch (error) {
      message.textContent = error.message;
      save.disabled = false;
    } finally { select.disabled = false; }
  };
  updateVisitTrackerUI();
  applyClientViewFilter();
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
const passwordInput = $('#adminPassword');
function showPassword(visible) {
  passwordInput.type = visible ? 'text' : 'password';
  $('#togglePassword').textContent = visible ? 'إخفاء' : 'إظهار';
}
$('#togglePassword').addEventListener('click', () => showPassword(passwordInput.type === 'password'));
$('#loginForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  showPassword(false);
  const password = passwordInput.value;
  loginError.textContent = ''; button.disabled = true; button.textContent = 'جارٍ التحقق...';
  try {
    const session = await fetch('/api/admin/session', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: password }) });
    const sessionResult = await session.json();
    if (session.status === 401) throw new Error('كلمة المرور غير صحيحة.');
    if (!session.ok) throw new Error(sessionResult.error || 'تعذر تسجيل الدخول.');
    showDashboard();
    passwordInput.value = '';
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
  $('#bulkStatus').append(new Option(label, value));
  const o1 = document.createElement('option'); o1.value = value; o1.textContent = label; $('#filterStatus').append(o1);
}

async function initHub(loaded = false) {
  clearError();
  try {
    if (!loaded) await loadCampaigns();
    $('[data-section="crm"]').click();
    refreshLeadCount();
    const first = campaigns[0]?.id;
    if (first) { await loadPage(first); await loadForm(first); }
    renderFormFields();
  } catch (error) { fail(error); }
}

// If a session already exists, open the hub directly.
loadCampaigns().then(() => { showDashboard(); return initHub(true); }).catch(() => {});
