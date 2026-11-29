import { applySecurityHeaders, json, requestError } from '../../lib/server-api.js';
import { defaultStore, guard } from '../../lib/crm.js';
import { loadTemplate, renderCampaignPage } from '../../lib/render.js';

export default async function handler(req,res) {
  applySecurityHeaders(res);res.setHeader('cache-control','no-store');
  if(req.method!=='GET')return json(res,405,{error:'الطريقة غير مسموحة.'});
  try {
    const store=defaultStore();
    const caller=await guard(req,res,store,['owner','administrator']);if(!caller)return;
    const query=new URL(req.url,'http://localhost').searchParams;
    const campaign=await store.getCampaign(query.get('campaign') || '');
    if(!campaign)return json(res,404,{error:'الحملة غير موجودة.'});
    const version=Number(query.get('version') || 0);
    const page=await store.getLandingPage(campaign.id,Number.isInteger(version)&&version>0?{version}:{latest:true});
    if(!page)return json(res,404,{error:'لا توجد نسخة من الصفحة.'});
    const formSchema=await store.getFormSchema(campaign.id);
    res.statusCode=200;res.setHeader('content-type','text/html; charset=utf-8');
    res.end(renderCampaignPage({campaign,page,formSchema},await loadTemplate()));
  } catch(e){return requestError(e,res);}
}
