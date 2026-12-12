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
let openLeadId = null;
let leadSummaryData = null;

const campaignName = (id) => campaigns.find((c) => c.id === id)?.name || id || '—';
const waLink = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '').replace(/^20/, '').replace(/^0/, '');
  return digits ? `https://wa.me/20${digits}` : '';
};
async function copyText(text, btn) {
  try { await navigator.clipboard.writeText(text); if (btn) { const old = btn.textContent; btn.textContent = 'تم النسخ ✓'; setTimeout(() => { btn.textContent = old; }, 1600); } }
  catch { fail(new Error('تعذر النسخ التلقائي — انسخ يدويًا.')); }
}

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
  if ($('#filterCredit').value) q.set('credit', $('#filterCredit').value);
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
    let result;
    try {
      ({ result } = await api(`/api/admin/leads?page=${page}&per_page=20&summary=1${qs ? `&${qs}` : ''}`));
    } catch (error) {
      // Roles without customer-data access get the metadata-only list.
      if (!/المالك أو المدير/.test(error.message || '')) throw error;
      ({ result } = await api(`/api/admin/leads?page=${page}&per_page=20${qs ? `&${qs}` : ''}`));
    }
    // Tolerate the legacy local-server shape ({leads: decrypted}) as well.
    leads = (result.leads || []).map((l) => ({ ...l, created_at: l.created_at || l.createdAt }));
    leadPagination = result.pagination || { page: 1, per_page: 20, total: leads.length, total_pages: 1, has_next: false, has_prev: false };
    leadSummaryData = result.summary || null;
    renderSummary();
    renderLeads();
  } catch (error) { fail(error); }
}

function renderSummary() {
  const box = $('#leadSummary');
  if (!leadSummaryData) { box.innerHTML = ''; return; }
  const s = leadSummaryData;
  const newCount = s.by_status?.new || 0;
  box.innerHTML = `
    <div class="summary-item"><strong>${escapeHtml(s.total)}</strong><span>إجمالي الطلبات</span></div>
    <div class="summary-item"><strong>${escapeHtml(s.today)}</strong><span>طلبات النهاردة</span></div>
    <div class="summary-item"><strong>${escapeHtml(newCount)}</strong><span>جديد لسه ما اتفتحش</span></div>
    <div class="summary-item tone-good"><strong>${escapeHtml(s.regular)}</strong><span>● ملتزم بالسداد</span></div>
    <div class="summary-item tone-bad"><strong>${escapeHtml(s.late)}</strong><span>● عنده تأخير</span></div>
    <div class="summary-item tone-unknown"><strong>${escapeHtml(s.unknown)}</strong><span>● سجل السداد غير معروف</span></div>`;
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
  list.innerHTML = leads.map((lead) => {
    const marker = lead.repayment || { label: 'سجل السداد غير مذكور', tone: 'unknown' };
    const phone = lead.phone || '';
    return `<article class="lead-card tone-border-${escapeHtml(marker.tone)}${openLeadId === lead.id ? ' is-open' : ''}" data-lead-card="${escapeHtml(lead.id)}">
    <div class="lead-head"><div>
      <h2>${escapeHtml(lead.name || lead.id)}</h2>
      <div class="lead-time">${escapeHtml(dateText(lead.created_at))} — ${escapeHtml(campaignName(lead.campaign_id))}</div></div>
      <div class="lead-badges">
        <span class="badge marker-${escapeHtml(marker.tone)}" title="حسب إفادة العميل في النموذج">${marker.tone === 'good' ? '●' : marker.tone === 'unknown' ? '○' : '●'} ${escapeHtml(marker.label)}</span>
        <span class="badge status-badge status-${escapeHtml(lead.status)}">${escapeHtml(STATUS_LABELS[lead.status] || lead.status)}</span>
        ${lead.duplicate ? '<span class="badge badge-dup">مكرر</span>' : ''}
      </div></div>
    <div class="lead-quick">
      ${phone ? `<span class="lead-phone" dir="ltr">${escapeHtml(phone)}</span>` : '<span class="muted">رقم الموبايل داخل التفاصيل</span>'}
      <span class="muted small">رقم الطلب: <span dir="ltr">${escapeHtml(lead.id)}</span></span>
    </div>
    <div class="row-actions">
      <label class="check-label"><input type="checkbox" data-select-lead="${escapeHtml(lead.id)}" ${selectedLeadIds.has(lead.id) ? 'checked' : ''} /> تحديد</label>
      ${phone ? `<a class="secondary-button link-btn" href="tel:${escapeHtml(phone)}">اتصال</a>
      <a class="secondary-button link-btn" href="${escapeHtml(waLink(phone))}" target="_blank" rel="noopener">واتساب</a>
      <button type="button" class="secondary-button" data-copy-phone="${escapeHtml(phone)}">نسخ الرقم</button>` : ''}
      <button type="button" class="primary-button" data-open-lead="${escapeHtml(lead.id)}" aria-expanded="${openLeadId === lead.id ? 'true' : 'false'}">${openLeadId === lead.id ? 'إغلاق التفاصيل' : 'فتح التفاصيل'}</button>
    </div>
  </article>`;
  }).join('');
  list.querySelectorAll('[data-select-lead]').forEach((cb) => cb.addEventListener('change', () => {
    if (cb.checked) selectedLeadIds.add(cb.dataset.selectLead); else selectedLeadIds.delete(cb.dataset.selectLead);
    updateBulkBar();
  }));
  list.querySelectorAll('[data-open-lead]').forEach((b) => b.addEventListener('click', () => openLead(b.dataset.openLead)));
  list.querySelectorAll('[data-copy-phone]').forEach((b) => b.addEventListener('click', () => copyText(b.dataset.copyPhone, b)));
  // Re-mount the open detail inside its card after a list re-render
  // (filter/page/update), so it never jumps to a separate panel.
  if (openLeadId && !leads.some((l) => l.id === openLeadId)) { openLeadId = null; currentLeadDetail = null; }
  if (openLeadId && currentLeadDetail?.lead?.id === openLeadId) {
    const card = list.querySelector(`[data-lead-card="${CSS.escape(openLeadId)}"]`);
    if (card) mountLeadDetail(card, currentLeadDetail);
  }
  updateBulkBar();
}

function updateBulkBar() {
  const bar = $('#bulkBar');
  bar.hidden = selectedLeadIds.size === 0;
  $('#bulkCount').textContent = `تم تحديد ${selectedLeadIds.size} طلب`;
}

$('#leadFilters').addEventListener('submit', (e) => { e.preventDefault(); selectedLeadIds.clear(); loadLeads(1); });
for (const id of ['#filterCampaign', '#filterStatus', '#filterCredit', '#filterFrom', '#filterTo']) {
  $(id).addEventListener('change', () => { selectedLeadIds.clear(); loadLeads(1); });
}
let searchTimer = null;
$('#filterSearch').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { selectedLeadIds.clear(); loadLeads(1); }, 450);
});
$('#clearFiltersBtn').addEventListener('click', () => {
  $('#leadFilters').reset();
  selectedLeadIds.clear();
  loadLeads(1);
});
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

// Lead detail (single-lead decrypt — answers appear only here, never in bulk).
// Accordion: details expand inline directly under the request card.
function closeLeadDetail() {
  document.querySelectorAll('.lead-inline-detail').forEach((el) => el.remove());
  document.querySelectorAll('[data-lead-card].is-open').forEach((el) => el.classList.remove('is-open'));
  document.querySelectorAll('[data-open-lead]').forEach((b) => { b.textContent = 'فتح التفاصيل'; b.setAttribute('aria-expanded', 'false'); });
  openLeadId = null;
}

function leadCardEl(id) {
  return document.querySelector(`[data-lead-card="${CSS.escape(id)}"]`);
}

async function openLead(id, { force = false, scroll = true } = {}) {
  if (openLeadId === id && !force) { closeLeadDetail(); currentLeadDetail = null; return; }
  clearError();
  closeLeadDetail();
  const card = leadCardEl(id);
  if (!card) return;
  openLeadId = id;
  card.classList.add('is-open');
  const toggleBtn = card.querySelector('[data-open-lead]');
  if (toggleBtn) { toggleBtn.textContent = 'إغلاق التفاصيل'; toggleBtn.setAttribute('aria-expanded', 'true'); }
  const box = document.createElement('div');
  box.className = 'lead-inline-detail';
  box.innerHTML = '<p class="muted detail-loading">جارٍ تحميل التفاصيل…</p>';
  card.append(box);
  if (scroll) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  try {
    const { result } = await api(`/api/admin/leads/${encodeURIComponent(id)}`);
    if (openLeadId !== id) return; // user closed/switched while loading
    currentLeadDetail = result;
    mountLeadDetail(card, result);
  } catch (error) {
    if (openLeadId !== id) return;
    box.innerHTML = `<p class="error detail-error">تعذر تحميل التفاصيل. ${escapeHtml(error.message || '')}</p>
      <button type="button" class="secondary-button" data-retry-lead="${escapeHtml(id)}">حاول تاني</button>`;
    box.querySelector('[data-retry-lead]')?.addEventListener('click', () => openLead(id, { force: true, scroll: false }));
  }
}

function mountLeadDetail(card, result) {
  card.querySelector('.lead-inline-detail')?.remove();
  const box = document.createElement('div');
  box.className = 'lead-inline-detail';
  box.innerHTML = leadDetailHtml(result);
  card.append(box);
  bindLeadDetail(box, result);
}

function leadDetailHtml(result) {
    const lead = result.lead;
    const answers = lead.answers || {};
    const phone = answers.phone || '';
    const markerTone = answers.creditHistory === 'regular' ? 'good'
      : answers.creditHistory === 'sometimes_late' ? 'warn'
      : answers.creditHistory === 'currently_late' ? 'bad' : 'unknown';
    const markerLabel = answers.creditHistoryLabel || answers.creditHistory || 'سجل السداد غير مذكور';
    const idx = leads.findIndex((l) => l.id === lead.id);
    const prevLead = idx > 0 ? leads[idx - 1] : null;
    const nextLead = idx >= 0 && idx < leads.length - 1 ? leads[idx + 1] : null;
    const knownKeys = ['id','createdAt','screening','name','phone','workType','workTypeLabel','workDetail','workAddress','creditHistory','creditHistoryLabel','consent','consentAt','employmentSector','employmentSectorLabel','workplaceType','workplaceTypeLabel','workplaceTypeOther','jobTitle','jobTitleLabel','jobTitleOther'];
    const extraFields = Object.entries(answers).filter(([k]) => !knownKeys.includes(k));
    const field = (label, value) => value ? `<div class="lead-field"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>` : '';
    return `

      <div class="detail-top">
        <div>
          <h3 class="detail-name">${escapeHtml(answers.name || lead.id)}</h3>
          <div class="lead-time">رقم الطلب <span dir="ltr">${escapeHtml(lead.id)}</span> — ${escapeHtml(dateText(lead.created_at))} — ${escapeHtml(campaignName(lead.campaign_id))}</div>
        </div>
        <div class="lead-badges">
          <span class="badge marker-${markerTone} big-badge" title="حسب إفادة العميل في النموذج">${markerTone === 'unknown' ? '○' : '●'} ${escapeHtml(markerLabel)}</span>
          <span class="badge status-badge status-${escapeHtml(lead.status)} big-badge">${escapeHtml(STATUS_LABELS[lead.status] || lead.status)}</span>
        </div>
      </div>
      ${result.duplicates?.isDuplicate ? '<p class="dup-banner">هذا الطلب مكرر: نفس رقم الموبايل ظهر في نفس الحملة من قبل.</p>' : ''}
      ${(result.alsoAppliedVia || []).length ? `<p class="dup-banner">هذا العميل قدّم أيضًا عبر حملة أخرى: ${result.alsoAppliedVia.map((x) => escapeHtml(x.campaignName || x.campaignId)).join('، ')}</p>` : ''}
      <div class="row-actions detail-actions">
        ${phone ? `<a class="primary-button link-btn" href="tel:${escapeHtml(phone)}">اتصال ${escapeHtml(phone)}</a>
        <a class="secondary-button link-btn" href="${escapeHtml(waLink(phone))}" target="_blank" rel="noopener">واتساب</a>
        <button type="button" class="secondary-button" id="copyPhoneBtn">نسخ الرقم</button>` : ''}
        <button type="button" class="secondary-button" id="copyCustomerBtn">نسخ بيانات العميل</button>
        <span class="detail-nav">
          <button type="button" class="secondary-button" id="prevLeadBtn" ${prevLead ? '' : 'disabled'}>→ الطلب السابق</button>
          <button type="button" class="secondary-button" id="nextLeadBtn" ${nextLead ? '' : 'disabled'}>الطلب التالي ←</button>
        </span>
      </div>
      <h3>بيانات التواصل</h3>
      <div class="lead-fields">
        ${field('الاسم', answers.name)}
        <div class="lead-field"><span>رقم الموبايل</span><strong dir="ltr">${escapeHtml(phone || '—')}</strong></div>
      </div>
      <h3>بيانات العمل</h3>
      <div class="lead-fields">
        ${field('طبيعة العمل', answers.workTypeLabel || answers.workType)}
        ${field('قطاع العمل', answers.employmentSectorLabel)}
        ${field('نوع جهة العمل', answers.workplaceTypeLabel)}
        ${field('المسمى الوظيفي', answers.jobTitleLabel || answers.jobTitle)}
        ${field('تفاصيل العمل', answers.workDetail)}
        ${field('عنوان العمل / المحافظة', answers.workAddress)}
      </div>
      <h3>باقي بيانات الطلب</h3>
      <div class="lead-fields">
        <div class="lead-field"><span>سجل السداد (حسب إفادة العميل)</span><strong>${escapeHtml(markerLabel)}</strong></div>
        ${field('الموافقة على استخدام البيانات', answers.consent === true ? 'نعم' : answers.consent === false ? 'لا' : '')}
        ${extraFields.map(([k, v]) => field(k, typeof v === 'object' ? JSON.stringify(v) : v)).join('')}
        <div class="lead-field"><span>النقاط (للترتيب فقط)</span><strong>${escapeHtml(lead.score ?? 0)} (${escapeHtml(SCORE_BAND_LABELS[lead.score_band || 'low'])})</strong></div>
        ${field('المسؤول', lead.assigned_to)}
        ${lead.follow_up_at ? field('موعد المتابعة', dateText(lead.follow_up_at)) : ''}
      </div>
      <p class="screening-note">علامة سجل السداد من إجابة العميل نفسه في النموذج، والنقاط للترتيب فقط — not a final lending decision; human review required. لا يوجد استعلام آي سكور فعلي أو قرار أهلية آلي.</p>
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
}

function bindLeadDetail(box, result) {
    const lead = result.lead;
    const answers = lead.answers || {};
    const phone = answers.phone || '';
    const markerLabel = answers.creditHistoryLabel || answers.creditHistory || 'سجل السداد غير مذكور';
    const idx = leads.findIndex((l) => l.id === lead.id);
    const prevLead = idx > 0 ? leads[idx - 1] : null;
    const nextLead = idx >= 0 && idx < leads.length - 1 ? leads[idx + 1] : null;
    const id = lead.id;
    box.querySelector('#copyPhoneBtn')?.addEventListener('click', (e) => copyText(phone, e.currentTarget));
    box.querySelector('#copyCustomerBtn').addEventListener('click', (e) => copyText([
      `الاسم: ${answers.name || '—'}`,
      `الموبايل: ${phone || '—'}`,
      `رقم الطلب: ${lead.id}`,
      `الحملة: ${campaignName(lead.campaign_id)}`,
      `الحالة: ${STATUS_LABELS[lead.status] || lead.status}`,
      `سجل السداد (حسب إفادة العميل): ${markerLabel}`,
      answers.workTypeLabel ? `طبيعة العمل: ${answers.workTypeLabel}` : '',
      answers.workDetail ? `تفاصيل العمل: ${answers.workDetail}` : '',
      answers.workAddress ? `عنوان العمل: ${answers.workAddress}` : '',
    ].filter(Boolean).join('\n'), e.currentTarget));
    box.querySelector('#prevLeadBtn')?.addEventListener('click', () => prevLead && openLead(prevLead.id));
    box.querySelector('#nextLeadBtn')?.addEventListener('click', () => nextLead && openLead(nextLead.id));
    box.querySelector('#leadUpdateForm').addEventListener('submit', async (e) => {
      e.preventDefault(); clearError();
      try {
        await api(`/api/admin/leads/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({
          status: box.querySelector('#leadStatus').value,
          assigned_to: box.querySelector('#leadAssignee').value.trim() || null,
          follow_up_at: box.querySelector('#leadFollowUp').value ? new Date(box.querySelector('#leadFollowUp').value).toISOString() : null,
        }) });
        await openLead(id, { force: true, scroll: false }); await loadLeads(leadPagination.page);
      } catch (error) { fail(error); }
    });
    box.querySelector('#leadNoteForm').addEventListener('submit', async (e) => {
      e.preventDefault(); clearError();
      try {
        await api(`/api/admin/leads/${encodeURIComponent(id)}/notes`, { method: 'POST', body: JSON.stringify({ body: box.querySelector('#leadNoteBody').value }) });
        await openLead(id, { force: true, scroll: false });
      } catch (error) { fail(error); }
    });
    box.querySelector('#leadTagForm').addEventListener('submit', async (e) => {
      e.preventDefault(); clearError();
      try {
        await api(`/api/admin/leads/${encodeURIComponent(id)}/tags`, { method: 'POST', body: JSON.stringify({ tag: box.querySelector('#leadTagInput').value }) });
        await openLead(id, { force: true, scroll: false });
      } catch (error) { fail(error); }
    });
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
