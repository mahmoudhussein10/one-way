import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomUUID, timingSafeEqual, scrypt } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync=promisify(scrypt);

const workTypeLabels = {shop:'محل تجاري',kiosk:'كشك',company:'صاحب شركة / مؤسسة',restaurant:'مطعم أو كافيه',trade:'تجارة وتوزيع',workshop:'ورشة أو نشاط صناعي',service:'خدمات أو عمل حر',employee:'موظف في شركة أو جهة',other:'نشاط أو عمل آخر'};
const creditLabels = {regular:'ملتزم بالسداد',sometimes_late:'حصل تأخير أحيانًا',currently_late:'عندي تأخير حالي',unknown:'مش عارف أو ما تعاملتش ائتمانيًا'};
const allowedWorkTypes = new Set(Object.keys(workTypeLabels));
const allowedCreditHistory = new Set(Object.keys(creditLabels));
const employmentSectorLabels = {government:'حكومي',private:'شركة / قطاع خاص',public:'قطاع عام'};
const workplaceTypeLabels = {
  government:{school:'مدرسة أو جامعة حكومية',government_authority:'وزارة أو هيئة حكومية',government_hospital:'مستشفى أو وحدة صحية حكومية',local_government:'محافظة أو حي أو وحدة محلية',other:'جهة حكومية أخرى'},
  private:{company:'شركة أو مكتب خاص',private_school:'مدرسة أو جامعة خاصة',private_hospital:'مستشفى أو عيادة خاصة',factory:'مصنع أو شركة إنتاج',private_shop:'محل أو نشاط تجاري خاص',other:'جهة خاصة أخرى'},
  public:{public_company:'شركة قطاع عام',public_authority:'هيئة أو مؤسسة عامة',public_hospital:'مستشفى قطاع عام',other:'جهة قطاع عام أخرى'}
};
const jobTitleLabels = {manager:'مدير / مشرف',teacher:'مدرس / معلم',accountant:'محاسب / مراجع',lawyer:'محامي',engineer:'مهندس',medical:'طبيب / صيدلي',sales:'مبيعات / مندوب',hr:'موارد بشرية',admin:'إداري / سكرتارية',technical:'فني / تشغيل',support:'خدمة عملاء',driver:'سائق',other:'وظيفة أخرى'};

export function json(res, status, data) {
  res.statusCode = status;
  res.setHeader('content-type','application/json; charset=utf-8');
  res.setHeader('cache-control','no-store');
  // GAP-3 fix (2026-11-29): admin handler JSON responses previously
  // carried no CSP / framing / referrer / permissions headers locally,
  // because only server.mjs's inline routes called applySecurityHeaders().
  // The values mirror vercel.json exactly, so on Vercel the function-set
  // headers duplicate the edge headers with identical values (harmless).
  applySecurityHeaders(res);
  res.end(JSON.stringify(data));
}

// Security headers shared by the local dev server and the Vercel deployment.
// Keep in sync with the headers block in vercel.json.
export const CONTENT_SECURITY_POLICY = "default-src 'self'; script-src 'self' https://connect.facebook.net; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https://www.facebook.com; connect-src 'self' https://connect.facebook.net https://www.facebook.com https://graph.facebook.com; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

export function securityHeaders() {
  return {
    'content-security-policy': CONTENT_SECURITY_POLICY,
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'same-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()'
  };
}

export function applySecurityHeaders(res) {
  for (const [name, value] of Object.entries(securityHeaders())) res.setHeader(name, value);
}

export async function readJson(req) {
  if (req.body !== undefined) {
    const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    if (Buffer.byteLength(raw) > 8192) throw Object.assign(new Error('Request too large'),{status:413});
    try { return typeof req.body === 'string' ? JSON.parse(req.body) : req.body; }
    catch { throw Object.assign(new Error('Invalid JSON'),{status:400}); }
  }
  const chunks=[]; let size=0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) throw Object.assign(new Error('Request too large'),{status:413});
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Invalid JSON'),{status:400}); }
}

export function normalizeSubmission(data) {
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

export function sameOrigin(req) {
  const origin=req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

export const ADMIN_SESSION_COOKIE = 'owf_admin_session';
export const ADMIN_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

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

export function adminSessionCookieValue(req) {
  return cookieValue(req, ADMIN_SESSION_COOKIE);
}

export function matchesAdminToken(supplied) {
  const token=process.env.ADMIN_TOKEN || '';
  const a=Buffer.from(token), b=Buffer.from(typeof supplied==='string'?supplied:'');
  return a.length >= 32 && a.length === b.length && timingSafeEqual(a,b);
}

// A user-chosen login code is verified against a salted, memory-hard hash.
// Keep the independent high-entropy ADMIN_TOKEN requirement for API Bearer auth.
export async function matchesAdminLogin(supplied) {
  const encoded=process.env.ADMIN_LOGIN_HASH || '';
  return encoded ? matchesPasswordHash(supplied, encoded) : matchesAdminToken(supplied);
}

export async function loginRole(supplied) {
  if (await matchesAdminLogin(supplied)) return 'owner';
  return await matchesPasswordHash(supplied, process.env.DIRECTOR_LOGIN_HASH) ? 'director' : null;
}

async function matchesPasswordHash(supplied, encoded) {
  if (!encoded) return false;
  if(typeof supplied!=='string' || supplied.length<1 || supplied.length>256)return false;
  const parts=encoded.split(':');
  if(parts.length!==3 || parts[0]!=='scrypt-v1' || !/^[A-Za-z0-9+/=]+$/.test(parts[1]) || !/^[A-Za-z0-9+/=]+$/.test(parts[2]))return false;
  const salt=Buffer.from(parts[1],'base64'),expected=Buffer.from(parts[2],'base64');
  if(salt.length!==16 || expected.length!==32)return false;
  const actual=await scryptAsync(supplied,salt,32,{N:16384,r:8,p:1});
  return timingSafeEqual(expected,actual);
}

// Admin sessions are random, unguessable IDs. The cookie never holds the raw
// admin token: a stolen session cookie can be revoked, while a stolen token
// cannot. Session records live in the store passed in (memory locally,
// Supabase `admin_sessions` in production — see supabase/migrations/001).
// Only the SHA-256 hash of a session ID is stored, never the ID itself.
export function newSessionId() {
  return randomBytes(32).toString('hex');
}

export function hashSessionId(id) {
  return createHash('sha256').update(id).digest('hex');
}

export function memorySessionStore() {
  const sessions = new Map();
  return {
    async create(idHash, expiresAt) { sessions.set(idHash, { expiresAt }); },
    async get(idHash) {
      const record = sessions.get(idHash);
      if (!record) return null;
      if (Date.now() > record.expiresAt) { sessions.delete(idHash); return null; }
      return record;
    },
    async revoke(idHash) { sessions.delete(idHash); }
  };
}

export function supabaseSessionStore() {
  return {
    async create(idHash, expiresAt) {
      await supabase('admin_sessions', { method: 'POST', headers: { prefer: 'return=minimal' }, body: JSON.stringify({ id_hash: idHash, expires_at: new Date(expiresAt).toISOString() }) });
    },
    async get(idHash) {
      const rows = await supabase(`admin_sessions?select=expires_at&id_hash=eq.${idHash}`, { method: 'GET' });
      if (!rows?.length) return null;
      const expiresAt = Date.parse(rows[0].expires_at);
      if (Number.isNaN(expiresAt) || Date.now() > expiresAt) return null;
      return { expiresAt };
    },
    async revoke(idHash) {
      await supabase(`admin_sessions?id_hash=eq.${idHash}`, { method: 'DELETE' });
    }
  };
}

// Bind restricted sessions to both their namespace and the current password hash.
function sessionKey(id) {
  return hashSessionId(id.startsWith('director.') ? id + ':' + process.env.DIRECTOR_LOGIN_HASH : id);
}

export async function validDirectorSession(req, store) {
  const id = adminSessionCookieValue(req);
  if (!process.env.DIRECTOR_LOGIN_HASH || !/^director\.[0-9a-f]{64}$/.test(id)) return false;
  try { return Boolean(await (store || supabaseSessionStore()).get(sessionKey(id))); }
  catch { return false; }
}

export async function createAdminSession(store, ttlSeconds = ADMIN_SESSION_TTL_SECONDS, role = 'owner') {
  if (!['owner', 'director'].includes(role)) throw new Error('Invalid session role');
  const id = (role === 'director' ? 'director.' : '') + newSessionId();
  const expiresAt = Date.now() + ttlSeconds * 1000;
  await store.create(sessionKey(id), expiresAt);
  return { id, expiresAt };
}

export async function validateAdminSession(store, id) {
  if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) return false;
  try {
    return (await store.get(hashSessionId(id))) !== null;
  } catch {
    return false;
  }
}

export async function revokeAdminSession(store, id) {
  if (typeof id !== 'string' || !/^(?:director\.)?[0-9a-f]{64}$/.test(id)) return;
  try { await store.revoke(sessionKey(id)); } catch { /* logout must not fail */ }
}

function sessionCookieSecure(req) {
  const forwardedProto=(req.headers['x-forwarded-proto'] || '').toString().split(',')[0].trim();
  return process.env.VERCEL==='1' || forwardedProto==='https';
}

export function setAdminSessionCookie(req,res,sessionId) {
  const secure=sessionCookieSecure(req);
  res.setHeader('set-cookie',`${ADMIN_SESSION_COOKIE}=${encodeURIComponent(sessionId)}; Path=/api/admin; HttpOnly; SameSite=Strict; Max-Age=${ADMIN_SESSION_TTL_SECONDS}${secure?'; Secure':''}`);
}

export function clearAdminSessionCookie(req,res) {
  const secure=sessionCookieSecure(req);
  res.setHeader('set-cookie',`${ADMIN_SESSION_COOKIE}=; Path=/api/admin; HttpOnly; SameSite=Strict; Max-Age=0${secure?'; Secure':''}`);
}

// Accepts, in order: a Bearer admin token (API clients), a valid session ID
// from the cookie, and — DEPRECATED, kept only so browsers logged in before
// the session change stay working until they log out — a cookie holding the
// raw admin token. The deprecated path is removed at the Supabase Auth
// cutover; new logins never issue it.
export async function authorized(req, store = null) {
  const bearer=(req.headers.authorization || '').replace(/^Bearer\s+/i,'');
  if (bearer && matchesAdminToken(bearer)) return true;
  const cookie = adminSessionCookieValue(req);
  if (!cookie) return false;
  if (matchesAdminToken(cookie)) return true;
  const sessionStore = store || supabaseSessionStore();
  return validateAdminSession(sessionStore, cookie);
}

function encryptionKey() {
  const key=Buffer.from(process.env.LEADS_ENCRYPTION_KEY || '', 'base64');
  if (key.length !== 32) throw new Error('LEADS_ENCRYPTION_KEY must be a base64-encoded 32-byte key.');
  return key;
}

export function encrypt(value) {
  const iv=randomBytes(12), cipher=createCipheriv('aes-256-gcm',encryptionKey(),iv);
  const data=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);
  return {iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:data.toString('base64')};
}

export function decrypt(record) {
  const decipher=createDecipheriv('aes-256-gcm',encryptionKey(),Buffer.from(record.iv,'base64'));
  decipher.setAuthTag(Buffer.from(record.tag,'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(record.data,'base64')),decipher.final()]).toString('utf8'));
}

function supabaseConfig() {
  const url=(process.env.SUPABASE_URL || '').replace(/\/$/,'');
  const key=process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const gatewayToken=process.env.SUPABASE_GATEWAY_TOKEN || '';
  if (!url || (!key && !gatewayToken)) throw new Error('Supabase server environment variables are missing.');
  return {url,key,gatewayToken};
}

export async function supabase(path, options={}) {
  const {url,key,gatewayToken}=supabaseConfig();
  // Shared-token callers have no auth.users UUID. Keep nullable actor FKs
  // null until Auth cutover; preserve their identity in audit details.
  if (typeof options.body === 'string') {
    const body=JSON.parse(options.body);
    if (body && !Array.isArray(body)) {
      for (const column of ['created_by','actor','author']) if (body[column] === 'legacy-admin') body[column]=null;
      if (path.split('?')[0] === 'audit_log' && JSON.parse(options.body).actor === 'legacy-admin') body.details={...body.details,authentication:'legacy-admin'};
      options={...options,body:JSON.stringify(body)};
    }
  }
  const headers={...(gatewayToken?{'x-oneway-backend-token':gatewayToken}:{apikey:key}),'content-type':'application/json',...(['POST','PATCH'].includes(options.method)?{prefer:'return=representation'}:{}),...(options.headers||{})};
  if (!gatewayToken && !key.startsWith('sb_secret_')) headers.authorization=`Bearer ${key}`;
  const localRest=process.env.LOCAL_POSTGRES_PREVIEW === '1';
  if(localRest && !['127.0.0.1','localhost','[::1]'].includes(new URL(url).hostname)) throw new Error('Local database preview requires a loopback endpoint.');
  if(gatewayToken && new URL(url).protocol!=='https:')throw new Error('The hosted database gateway requires HTTPS.');
  const response=await fetch(`${url}${gatewayToken?'/functions/v1/one-way-data':localRest?'':'/rest/v1'}/${path}`,{...options,headers});
  const body=await response.text();
  let data=null;
  if (body) { try { data=JSON.parse(body); } catch { data={message:'Unexpected response from database.'}; } }
  if (!response.ok) {
    const error=new Error(data?.message || 'Database request failed.');
    error.status=response.status;
    error.details=data;
    throw error;
  }
  return data;
}

// Rate-limit keys use a dedicated secret. Set RATE_LIMIT_SECRET in the
// environment; when it is absent, a sub-key is derived from ADMIN_TOKEN with
// HKDF domain separation — never the raw token or the encryption key. Key
// material must never be reused across purposes (audit finding #3).
export function rateLimitSecret() {
  const dedicated = process.env.RATE_LIMIT_SECRET || '';
  if (dedicated) return dedicated;
  const token = process.env.ADMIN_TOKEN || '';
  if (!token) return 'missing-secret';
  return hkdfSync('sha256', token, 'one-way/rate-limit', 'one-way/rate-limit/v1', 32).toString('hex');
}

export function rateLimitKey(scope, ip) {
  return createHmac('sha256', rateLimitSecret()).update(`${scope}:${ip}`).digest('hex');
}

export async function rateLimited(req, scope) {
  const ip=(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown').toString().split(',')[0].trim();
  const key=rateLimitKey(scope, ip);
  const result=await supabase('rpc/consume_request_limit',{method:'POST',body:JSON.stringify({p_key:key,p_window_seconds:60,p_max_requests:scope==='admin-login'?5:scope==='admin'?120:30})});
  return result !== true;
}

export function createReference() {
  const date=new Date();
  return `OW-${String(date.getFullYear()).slice(-2)}${String(date.getMonth()+1).padStart(2,'0')}-${randomBytes(3).toString('hex').toUpperCase()}`;
}

export function requestError(error,res) {
  const status=[400,413].includes(error.status)?error.status:500;
  if (status === 500) console.error('API request failed:',error.message);
  return json(res,status,{error:status===500?'حصل خطأ في الخادم. حاول مرة تانية.':error.message});
}

export function newIdempotencyHash(value) {
  return createHash('sha256').update(value || randomUUID()).digest('hex');
}
