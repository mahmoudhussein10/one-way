import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, createCipheriv, createDecipheriv, createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import { applySecurityHeaders, createAdminSession, memorySessionStore, revokeAdminSession, validateAdminSession, ADMIN_SESSION_TTL_SECONDS, loginRole } from './lib/server-api.js';
import { createLocalStore, createSupabaseStore } from './lib/store.js';
import { normalizeForCampaign } from './lib/form-submission.js';
import { buildLeadMetadata, getCampaignPage, getPublishedCampaign } from './lib/campaign-engine.js';
import { loadTemplate, renderCampaignPage } from './lib/render.js';
import { createCampaignsHandler } from './api/admin/campaigns.js';
import { createCampaignPageHandler } from './api/admin/campaign-page.js';
import { createCampaignFormHandler } from './api/admin/campaign-form.js';
import { createLeadsHandler } from './api/admin/leads.js';
import { createSettingsHandler } from './api/admin/settings.js';
import analyticsHandler from './api/admin/analytics.js';
import spendHandler from './api/admin/spend.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
const leadsPath = path.resolve(root, process.env.LEADS_FILE || './data/leads.json');
const token = process.env.ADMIN_TOKEN || '';
const key = Buffer.from(process.env.LEADS_ENCRYPTION_KEY || '', 'base64');
if (Buffer.byteLength(token) < 32) throw new Error('ADMIN_TOKEN must contain at least 32 bytes. Set it in .env.');
if (key.length !== 32) throw new Error('LEADS_ENCRYPTION_KEY must be a base64 encoded 32-byte key. Set it in .env.');

const rateLimits = new Map();
const rateWindowMs = 60_000;
const rateMax = 30;
// GAP-4 fix (2026-11-29): the admin API scope gets a higher budget than
// the default 30/min — a single dashboard load + ordinary clicking
// tripped 30/min locally. Login stays at 5/min. Unauthenticated calls
// still count toward the same per-IP bucket (splitting authed/anonymous
// buckets is a follow-up, not done here).
const adminRateMax = 120;
const allowedWorkTypes = new Set(['shop','kiosk','company','restaurant','trade','workshop','service','employee','other']);
const allowedCreditHistory = new Set(['regular','sometimes_late','currently_late','unknown']);
const workTypeLabels = {shop:'محل تجاري',kiosk:'كشك',company:'صاحب شركة / مؤسسة',restaurant:'مطعم أو كافيه',trade:'تجارة وتوزيع',workshop:'ورشة أو نشاط صناعي',service:'خدمات أو عمل حر',employee:'موظف في شركة أو جهة',other:'نشاط أو عمل آخر'};
const creditLabels = {regular:'ملتزم بالسداد',sometimes_late:'حصل تأخير أحيانًا',currently_late:'عندي تأخير حالي',unknown:'مش عارف أو ما تعاملتش ائتمانيًا'};
const employmentSectorLabels = {government:'حكومي',private:'شركة / قطاع خاص',public:'قطاع عام'};
const workplaceTypeLabels = {
  government:{school:'مدرسة أو جامعة حكومية',government_authority:'وزارة أو هيئة حكومية',government_hospital:'مستشفى أو وحدة صحية حكومية',local_government:'محافظة أو حي أو وحدة محلية',other:'جهة حكومية أخرى'},
  private:{company:'شركة أو مكتب خاص',private_school:'مدرسة أو جامعة خاصة',private_hospital:'مستشفى أو عيادة خاصة',factory:'مصنع أو شركة إنتاج',private_shop:'محل أو نشاط تجاري خاص',other:'جهة خاصة أخرى'},
  public:{public_company:'شركة قطاع عام',public_authority:'هيئة أو مؤسسة عامة',public_hospital:'مستشفى قطاع عام',other:'جهة قطاع عام أخرى'}
};
const jobTitleLabels = {manager:'مدير / مشرف',teacher:'مدرس / معلم',accountant:'محاسب / مراجع',lawyer:'محامي',engineer:'مهندس',medical:'طبيب / صيدلي',sales:'مبيعات / مندوب',hr:'موارد بشرية',admin:'إداري / سكرتارية',technical:'فني / تشغيل',support:'خدمة عملاء',driver:'سائق',other:'وظيفة أخرى'};

function json(res, status, data) {
  const body = JSON.stringify(data);
  applySecurityHeaders(res);
  res.writeHead(status, {'content-type':'application/json; charset=utf-8','content-length':Buffer.byteLength(body),'cache-control':'no-store','x-content-type-options':'nosniff'});
  res.end(body);
}
function encrypt(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);
  return {iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:data.toString('base64')};
}
function decrypt(record) {
  const decipher = createDecipheriv('aes-256-gcm',key,Buffer.from(record.iv,'base64'));
  decipher.setAuthTag(Buffer.from(record.tag,'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(record.data,'base64')),decipher.final()]).toString('utf8'));
}
function tokenMatches(supplied) {
  const a = Buffer.from(token);
  const b = Buffer.from(typeof supplied === 'string' ? supplied : '');
  return a.length === b.length && timingSafeEqual(a,b);
}
function cookieValue(req,name) {
  const prefix=`${name}=`;
  for (const part of (req.headers.cookie || '').split(';')) {
    const item=part.trim();
    if (item.startsWith(prefix)) {
      try { return decodeURIComponent(item.slice(prefix.length)); } catch { return ''; }
    }
  }
  return '';
}
async function authorized(req) {
  const bearer=(req.headers.authorization || '').replace(/^Bearer\s+/i,'');
  if (bearer && tokenMatches(bearer)) return true;
  const cookie = cookieValue(req,'owf_admin_session');
  if (!cookie) return false;
  if (tokenMatches(cookie)) return true; // DEPRECATED legacy raw-token cookie
  return validateAdminSession(adminSessions, cookie);
}
// Local admin sessions live in memory (dev only). The cookie holds a random
// session ID, never the raw admin token — see lib/server-api.js. Production
// uses the Supabase-backed store; the deprecated raw-token cookie is still
// accepted here until the Supabase Auth cutover.
const adminSessions = memorySessionStore();
async function setAdminSession(req,res,clear=false,role='owner') {
  const secure=req.headers['x-forwarded-proto']==='https';
  if (clear) {
    const sessionId = cookieValue(req,'owf_admin_session');
    if (sessionId) await revokeAdminSession(adminSessions, sessionId);
    res.setHeader('set-cookie',`owf_admin_session=; Path=/api/admin; HttpOnly; SameSite=Strict; Max-Age=0${secure?'; Secure':''}`);
    return;
  }
  const session = await createAdminSession(adminSessions, ADMIN_SESSION_TTL_SECONDS, role);
  res.setHeader('set-cookie',`owf_admin_session=${encodeURIComponent(session.id)}; Path=/api/admin; HttpOnly; SameSite=Strict; Max-Age=${ADMIN_SESSION_TTL_SECONDS}${secure?'; Secure':''}`);
}
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}
function rateLimited(req,scope='leads') {
  const ip = req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const key=`${ip}:${scope}`;
  const recent = (rateLimits.get(key) || []).filter(time => now - time < rateWindowMs);
  const max=scope==='admin-login'?5:scope==='admin'?adminRateMax:rateMax;
  if (recent.length >= max) { rateLimits.set(key,recent); return true; }
  recent.push(now); rateLimits.set(key,recent); return false;
}
async function readBody(req) {
  const chunks=[]; let size=0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) throw Object.assign(new Error('Request too large'),{status:413});
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Invalid JSON'),{status:400}); }
}
function normalizeSubmission(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {error:'بيانات الطلب غير مكتملة.'};
  const clean = value => typeof value === 'string' ? value.trim() : '';
  const name=clean(data.name), phone=clean(data.phone).replace(/[\s()-]/g,''), workType=clean(data.workType);
  const workAddress=clean(data.workAddress), creditHistory=clean(data.creditHistory);
  let workDetail=clean(data.workDetail);
  const employmentSector=clean(data.employmentSector), workplaceType=clean(data.workplaceType), workplaceTypeOther=clean(data.workplaceTypeOther);
  const jobTitle=clean(data.jobTitle), jobTitleOther=clean(data.jobTitleOther);
  let employmentSectorLabel='', workplaceTypeLabel='', jobTitleLabel='';
  const normalizedPhone = phone.replace(/^\+?20/,'').replace(/^0/,'');
  if (name.length < 3 || name.length > 100) return {error:'اكتب الاسم بالكامل (من ٣ إلى ١٠٠ حرف).'};
  if (!/^1[0125]\d{8}$/.test(normalizedPhone)) return {error:'رقم الموبايل المصري غير صحيح.'};
  if (!allowedWorkTypes.has(workType)) return {error:'اختار طبيعة الشغل من القائمة.'};
  if (workType !== 'employee' && (workDetail.length < 2 || workDetail.length > 150)) return {error:'اكتب طبيعة الشغل بالتفصيل.'};
  if (workType === 'employee') {
    employmentSectorLabel=Object.hasOwn(employmentSectorLabels,employmentSector) ? employmentSectorLabels[employmentSector] : '';
    if (!employmentSectorLabel) return {error:'اختار قطاع جهة العمل.'};
    const sectorWorkplaces=workplaceTypeLabels[employmentSector];
    if (!sectorWorkplaces || !Object.hasOwn(sectorWorkplaces,workplaceType)) return {error:'اختار نوع جهة العمل.'};
    workplaceTypeLabel=workplaceType === 'other' ? workplaceTypeOther : sectorWorkplaces[workplaceType];
    if (workplaceType === 'other' && (workplaceTypeOther.length < 2 || workplaceTypeOther.length > 100)) return {error:'اكتب نوع جهة العمل باختصار.'};
    if (jobTitle.length < 2 || jobTitle.length > 100) return {error:'اكتب مسماك الوظيفي أو طبيعة شغلك بالتفصيل.'};
    jobTitleLabel=jobTitle;
    workDetail=`${employmentSectorLabel} — ${workplaceTypeLabel} — ${jobTitleLabel}`;
  }
  if (workAddress.length < 4 || workAddress.length > 250) return {error:'اكتب عنوان الشغل بشكل مختصر.'};
  if (!allowedCreditHistory.has(creditHistory)) return {error:'اختار حالة سجل السداد.'};
  if (data.consent !== true) return {error:'الموافقة على استخدام البيانات مطلوبة.'};
  return {value:{name,phone,workType,workTypeLabel:workTypeLabels[workType],workDetail,employmentSector,employmentSectorLabel,workplaceType,workplaceTypeLabel,workplaceTypeOther,jobTitle,jobTitleLabel,jobTitleOther,workAddress,creditHistory,creditHistoryLabel:creditLabels[creditHistory],consent:true,consentAt:new Date().toISOString()}};
}
function createReference() {
  const date = new Date();
  return `OW-${String(date.getFullYear()).slice(-2)}${String(date.getMonth()+1).padStart(2,'0')}-${randomBytes(3).toString('hex').toUpperCase()}`;
}
function requestError(error,res) {
  if (!res.headersSent) json(res,error.status || 500,{error:error.status ? error.message : 'حصل خطأ في الخادم. حاول مرة تانية.'});
  else res.destroy();
}
function html(res, status, body) {
  applySecurityHeaders(res);
  res.writeHead(status,{'content-type':'text/html; charset=utf-8','content-length':Buffer.byteLength(body),'cache-control':'no-cache','x-content-type-options':'nosniff','referrer-policy':'same-origin','x-frame-options':'DENY'});
  res.end(body);
}
function notFoundHtml() {
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>الصفحة غير موجودة | One Way Finance</title><link rel="stylesheet" href="/styles.css" /></head><body><main style="max-width:560px;margin:120px auto;padding:0 24px;text-align:center"><h1>الصفحة غير موجودة</h1><p>الرابط اللي وصلت له مش متاح أو الحملة متوقفة حاليًا.</p><p><a href="/">العودة للصفحة الرئيسية</a></p></main></body></html>`;
}

// Local platform store: data dir is the directory of LEADS_FILE when set,
// DATA_DIR when set, otherwise ./data under the repo root. The store seeds
// the `original` campaign + form schema v1 on first use.
const storeOptions = { sessionStore: adminSessions };
if (process.env.LEADS_FILE) {
  storeOptions.leadsPath = leadsPath;
  storeOptions.platformPath = path.join(path.dirname(leadsPath), 'platform.json');
} else if (process.env.DATA_DIR) {
  const dataDir = path.resolve(root, process.env.DATA_DIR);
  storeOptions.leadsPath = path.join(dataDir, 'leads.json');
  storeOptions.platformPath = path.join(dataDir, 'platform.json');
}
if (process.env.LOCAL_POSTGRES_PREVIEW === '1' && !['127.0.0.1','localhost','[::1]'].includes(new URL(process.env.SUPABASE_URL).hostname)) throw new Error('LOCAL_POSTGRES_PREVIEW requires a loopback REST endpoint.');
const store = process.env.LOCAL_POSTGRES_PREVIEW === '1' ? createSupabaseStore() : createLocalStore(root, storeOptions);
if (process.env.LOCAL_POSTGRES_PREVIEW === '1') store.sessionStore=adminSessions;

// Admin API handlers (Phases 3-4), bound to the local store once. The
// dispatcher below routes /api/admin/* to them; analytics/spend take deps
// (store + a no-op rate limiter — the dispatcher already rate-limits).
const campaignsHandler = createCampaignsHandler(store);
const campaignPageHandler = createCampaignPageHandler(store);
const campaignFormHandler = createCampaignFormHandler(store);
const leadsHandler = createLeadsHandler(store);
const settingsHandler = createSettingsHandler(store);
const adminHandlerDeps = { store, rateLimited: async () => false };

const server = http.createServer(async (req,res) => {
  try {
    const url = new URL(req.url,'http://localhost');
    if (process.env.NODE_ENV === 'production' && req.headers['x-forwarded-proto'] !== 'https') return json(res,400,{error:'HTTPS is required.'});
    if (url.pathname === '/api/admin/session' && ['POST','DELETE'].includes(req.method)) {
      if (!sameOrigin(req)) return json(res,403,{error:'مصدر الطلب غير مسموح.'});
      if (req.method === 'DELETE') {
        await setAdminSession(req,res,true);
        return json(res,200,{ok:true});
      }
      if (rateLimited(req,'admin-login')) return json(res,429,{error:'محاولات كتير في وقت قصير. حاول بعد دقيقة.'});
      const data=await readBody(req);
      const role = await loginRole(data?.token);
      if (!role) return json(res,401,{error:'كلمة المرور غير صحيحة.'});
      await setAdminSession(req,res,false,role);
      return json(res,200,{ok:true,expiresInSeconds:ADMIN_SESSION_TTL_SECONDS});
    }
    if (url.pathname === '/api/admin/session') { res.setHeader('allow','POST, DELETE'); return json(res,405,{error:'الطريقة غير مسموحة.'}); }
    if (url.pathname === '/api/meta-pixel-config' && req.method === 'GET') {
      const configuredId=String(process.env.NEXT_PUBLIC_META_PIXEL_ID || '');
      const pixelId=/^\d{5,20}$/.test(configuredId)?configuredId:'';
      return json(res,200,{pixelId});
    }
    if (url.pathname === '/api/meta-pixel-config') { res.setHeader('allow','GET'); return json(res,405,{error:'الطريقة غير مسموحة.'}); }
    if (url.pathname === '/api/leads' && req.method === 'POST') {
      if (!sameOrigin(req)) return json(res,403,{error:'مصدر الطلب غير مسموح.'});
      if (rateLimited(req)) return json(res,429,{error:'طلبات كتير في وقت قصير. حاول بعد دقيقة.'});
      const data = await readBody(req);
      if (data.website) return json(res,400,{error:'تعذر التحقق من الطلب.'});
      const result = await normalizeForCampaign(store, data);
      if (result.error) return json(res,400,{error:result.error});
      const suppliedIdempotency = req.headers['idempotency-key'];
      const idempotencyHash = typeof suppliedIdempotency === 'string' ? createHash('sha256').update(suppliedIdempotency).digest('hex') : randomUUID();
      const id=createReference(), createdAt=new Date().toISOString();
      // Attribution stamping (Phase 2): campaign resolved from campaignSlug
      // (falls back to `original`), phone HMAC, attribution metadata only,
      // form schema version. Applicant answers stay in the encrypted blob.
      const metadata = await buildLeadMetadata(store, { campaignSlug: data.campaignSlug, phone: result.value.phone, attribution: data.attribution });
      const record = { id, createdAt, idempotencyHash, encrypted: encrypt({...result.value,id,createdAt,screening:{status:'needs_manual_review',reasonCodes:['POLICY_NOT_CONFIGURED'],rulesVersion:'unconfigured'}}), campaignId: metadata.campaignId, status: 'new', phoneHash: metadata.phoneHash, attribution: metadata.attribution, formSchemaVersion: metadata.formSchemaVersion, score: 0, scoreReasons: [] };
      const { record: savedRecord, duplicate } = await store.saveLead(record);
      return json(res,duplicate?200:201,{id:savedRecord.id,createdAt:savedRecord.createdAt,...(duplicate?{duplicate:true}:{})});
    }
    // Admin-only preview of a draft page version (Phase 2; the full admin
    // hub is Phase 3). Reuses the existing session auth. Two paths: the
    // legacy /admin/preview and /api/admin/preview — the admin session
    // cookie is scoped to Path=/api/admin, so only the /api/admin/*
    // path carries it on a plain browser navigation.
    if ((url.pathname === '/admin/preview' || url.pathname === '/api/admin/preview') && req.method === 'GET') {
      if (!(await authorized(req))) return json(res,401,{error:'رمز لوحة الإدارة غير صحيح.'});
      const campaignId = url.searchParams.get('campaign') || '';
      const version = Number(url.searchParams.get('version') || '0');
      const campaigns = await store.listCampaigns();
      const campaign = campaigns.find((c) => c.id === campaignId);
      if (!campaign) return json(res,404,{error:'الحملة غير موجودة.'});
      // No version given: preview the latest version (usually a draft).
      const page = await store.getLandingPage(campaign.id, Number.isFinite(version) && version > 0 ? { version } : { latest: true });
      if (!page) return json(res,404,{error:'لا توجد نسخة من الصفحة.'});
      const schema = await store.getFormSchema(campaign.id);
      return html(res,200,renderCampaignPage({ campaign, page, formSchema: schema }, await loadTemplate()));
    }
    // Admin API dispatcher (Phases 3-4): every /api/admin/* route except
    // /api/admin/session (handled above) and /api/admin/preview (handled
    // above) delegates to the Phase 3/4 handlers with the local store.
    // Same-origin + rate limit run once here; the handlers run their own
    // session authorization (cookie via store.sessionStore, or Bearer).
    // The old inline /api/admin/leads handler (bulk-decrypt, no
    // pagination) is replaced by the Phase 3 leads handler.
    if (url.pathname.startsWith('/api/admin/')) {
      if (!sameOrigin(req)) return json(res,403,{error:'مصدر الطلب غير مسموح.'});
      if (rateLimited(req,'admin')) return json(res,429,{error:'طلبات كتير في وقت قصير. حاول بعد دقيقة.'});
      const adminRoutes = [
        [/^\/api\/admin\/campaigns\/[^/]+\/page(\/.*)?$/, campaignPageHandler],
        [/^\/api\/admin\/campaigns\/[^/]+\/form(\/.*)?$/, campaignFormHandler],
        [/^\/api\/admin\/campaigns(\/.*)?$/, campaignsHandler],
        [/^\/api\/admin\/leads(\/.*)?$/, leadsHandler],
        [/^\/api\/admin\/analytics$/, (req2, res2) => analyticsHandler(req2, res2, adminHandlerDeps)],
        [/^\/api\/admin\/spend$/, (req2, res2) => spendHandler(req2, res2, adminHandlerDeps)],
        [/^\/api\/admin\/settings(\/.*)?$/, settingsHandler],
      ];
      for (const [pattern, h] of adminRoutes) {
        if (pattern.test(url.pathname)) return h(req, res);
      }
      return json(res,404,{error:'المسار غير موجود.'});
    }
    // Published campaign landing page. Unknown slug, draft, or paused
    // campaign -> 404 for the public.
    const campaignMatch = url.pathname.match(/^\/c\/([A-Za-z0-9_-]+)$/);
    if (campaignMatch && req.method === 'GET') {
      const campaign = await getPublishedCampaign(store, campaignMatch[1]);
      if (!campaign) return html(res,404,notFoundHtml());
      const pageData = await getCampaignPage(store, campaign);
      return html(res,200,renderCampaignPage(pageData, await loadTemplate()));
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res,404,{error:'المسار غير موجود.'});
    const requested = url.pathname === '/admin' ? 'dashboard.html' : decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname).replace(/^\/+/, '');
    const allowed = new Set(['index.html','styles.css','app.js','campaign-form.js','campaign.css','tracking.js','dashboard.html','dashboard.css','dashboard.js','public-logo.png']);
    if (!allowed.has(requested) && !/^images\/[a-zA-Z0-9_-]+\.(png|jpe?g|webp|avif)$/.test(requested)) return json(res,404,{error:'الملف غير موجود.'});
    const content=await readFile(path.join(root,requested));
    const types={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.avif':'image/avif'};
    applySecurityHeaders(res);
    res.writeHead(200,{'content-type':types[path.extname(requested)] || 'application/octet-stream','cache-control':'no-cache','x-content-type-options':'nosniff','referrer-policy':'same-origin','x-frame-options':'DENY'});
    if (req.method === 'HEAD') return res.end();
    res.end(content);
  } catch (error) { requestError(error,res); }
});

server.listen(port,host,()=>process.stdout.write(`One Way Finance app listening on http://${host}:${port}\n`));
