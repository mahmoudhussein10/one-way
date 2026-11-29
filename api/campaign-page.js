// GET /c/<slug> on Vercel: renders a published campaign landing page via
// lib/campaign-engine.js + lib/render.js using the Supabase store.
// Unknown slug, draft, or paused campaign -> 404.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applySecurityHeaders } from '../lib/server-api.js';
import { createSupabaseStore } from '../lib/store.js';
import { getCampaignPage, getPublishedCampaign } from '../lib/campaign-engine.js';
import { renderCampaignPage } from '../lib/render.js';

function notFoundHtml() {
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>الصفحة غير موجودة | One Way Finance</title><link rel="stylesheet" href="/styles.css" /></head><body><main style="max-width:560px;margin:120px auto;padding:0 24px;text-align:center"><h1>الصفحة غير موجودة</h1><p>الرابط اللي وصلت له مش متاح أو الحملة متوقفة حاليًا.</p><p><a href="/">العودة للصفحة الرئيسية</a></p></main></body></html>`;
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('allow', 'GET');
    applySecurityHeaders(res);
    res.statusCode = 405;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    return res.end(JSON.stringify({ error: 'الطريقة غير مسموحة.' }));
  }
  try {
    const url = new URL(req.url, 'http://localhost');
    const slug = url.searchParams.get('slug') || url.pathname.replace(/^\/c\//, '');
    const store = createSupabaseStore();
    const campaign = await getPublishedCampaign(store, slug);
    applySecurityHeaders(res);
    if (!campaign) {
      res.statusCode = 404;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.setHeader('cache-control', 'no-cache');
      return res.end(notFoundHtml());
    }
    const pageData = await getCampaignPage(store, campaign);
    const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const template = await readFile(path.join(root, 'index.html'), 'utf8');
    res.statusCode = 200;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.setHeader('cache-control', 'no-cache');
    return res.end(renderCampaignPage(pageData, template));
  } catch (error) {
    console.error('Campaign page failed:', error.message);
    applySecurityHeaders(res);
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    return res.end(JSON.stringify({ error: 'حصل خطأ في الخادم. حاول مرة تانية.' }));
  }
}
