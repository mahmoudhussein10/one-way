// One serverless entry point for Hobby hosting; existing handlers remain reusable.
import submit from './leads.js';
import pixel from './meta-pixel-config.js';
import campaignPage from './campaign-page.js';
import session from './admin/session.js';
import campaigns from './admin/campaigns.js';
import page from './admin/campaign-page.js';
import form from './admin/campaign-form.js';
import leads from './admin/leads.js';
import settings from './admin/settings.js';
import analytics from './admin/analytics.js';
import spend from './admin/spend.js';
import preview from './admin/preview.js';
import { applySecurityHeaders, json, requestError } from '../lib/server-api.js';

export default async function handler(req,res) {
  applySecurityHeaders(res);res.setHeader('cache-control','no-store');
  try {
    const url=new URL(req.url || '/', 'http://localhost');
    const routed=req.query?.__route || url.searchParams.get('__route');
    if(routed){
      const path=Array.isArray(routed)?routed.join('/'):routed;
      url.pathname='/api/'+path;
      url.searchParams.delete('__route');
      req.url=url.pathname+url.search;
      if(req.query){req.query={...req.query};delete req.query.__route;}
    }
    const path=url.pathname;
    const routes=[
      [/^\/api\/leads$/,submit],
      [/^\/api\/meta-pixel-config$/,pixel],
      [/^\/api\/campaign-page$/,campaignPage],
      [/^\/api\/admin\/session$/,session],
      [/^\/api\/admin\/preview$/,preview],
      [/^\/api\/admin\/campaigns\/[^/]+\/page(?:\/|$)/,page],
      [/^\/api\/admin\/campaigns\/[^/]+\/form(?:\/|$)/,form],
      [/^\/api\/admin\/campaigns(?:\/|$)/,campaigns],
      [/^\/api\/admin\/leads(?:\/|$)/,leads],
      [/^\/api\/admin\/settings$/,settings],
      [/^\/api\/admin\/analytics$/,analytics],
      [/^\/api\/admin\/spend$/,spend],
    ];
    for(const [pattern,route] of routes)if(pattern.test(path))return await route(req,res);
    return json(res,404,{error:'المسار غير موجود.'});
  }catch(error){return requestError(error,res);}
}
