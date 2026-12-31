import { adminSessionCookieValue, clearAdminSessionCookie, createAdminSession, json, loginRole, rateLimited, readJson, requestError, revokeAdminSession, sameOrigin, setAdminSessionCookie, supabaseSessionStore, ADMIN_SESSION_TTL_SECONDS } from '../../lib/server-api.js';

export default async function handler(req,res) {
  if (!['POST','DELETE'].includes(req.method)) { res.setHeader('allow','POST, DELETE'); return json(res,405,{error:'الطريقة غير مسموحة.'}); }
  try {
    if (!sameOrigin(req)) return json(res,403,{error:'مصدر الطلب غير مسموح.'});
    if (req.method==='DELETE') {
      const sessionId = adminSessionCookieValue(req);
      if (sessionId) await revokeAdminSession(supabaseSessionStore(), sessionId);
      clearAdminSessionCookie(req,res);
      return json(res,200,{ok:true});
    }
    if (await rateLimited(req,'admin-login')) return json(res,429,{error:'محاولات كتير في وقت قصير. حاول بعد دقيقة.'});
    const data=await readJson(req);
    const role = await loginRole(data?.token);
    if (!role) return json(res,401,{error:'كلمة المرور غير صحيحة.'});
    const session = await createAdminSession(supabaseSessionStore(), ADMIN_SESSION_TTL_SECONDS, role);
    setAdminSessionCookie(req,res,session.id);
    return json(res,200,{ok:true,expiresInSeconds:ADMIN_SESSION_TTL_SECONDS});
  } catch (error) { return requestError(error,res); }
}
