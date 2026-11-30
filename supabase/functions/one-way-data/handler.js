// Server-to-server access to One Way tables only. No project credential is returned.
const TABLES = new Set(['leads','request_limits','profiles','campaigns','landing_pages','landing_page_versions','form_schemas','form_schema_versions','lead_events','lead_notes','lead_tags','lead_tag_links','scoring_rules','ad_spend','admin_sessions','audit_log','settings']);
const METHODS = new Set(['GET','HEAD','POST','PATCH','DELETE']);
const reply=(status,message)=>Response.json({message},{status,headers:{'cache-control':'no-store'}});

export function createDataGateway({ tokenHash, projectUrl, serviceKey, fetchImpl=fetch }) {
  return async function handler(req) {
    const token=req.headers.get('x-oneway-backend-token') || '';
    if(token.length<32 || token.length>256)return reply(401,'Unauthorized');
    const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token)));
    const expected=Uint8Array.from(tokenHash.match(/../g),x=>parseInt(x,16));
    let difference=digest.length^expected.length;
    for(let i=0;i<digest.length;i++)difference|=digest[i]^(expected[i] || 0);
    if(difference!==0)return reply(401,'Unauthorized');
    if(!METHODS.has(req.method))return reply(405,'Method not allowed');
    // This endpoint is for the Vercel backend, never a browser client.
    if(req.headers.has('origin'))return reply(403,'Browser access is not allowed');
    const url=new URL(req.url),parts=url.pathname.split('/').filter(Boolean);
    const index=parts.indexOf('one-way-data');
    const resource=index<0?'':parts.slice(index+1).join('/');
    if(!TABLES.has(resource) && resource!=='rpc/consume_request_limit')return reply(404,'Resource not available');
    if(resource.startsWith('rpc/') && req.method!=='POST')return reply(405,'Method not allowed');
    if(!projectUrl || !serviceKey)return reply(503,'Backend configuration unavailable');
    let body;
    if(!['GET','HEAD'].includes(req.method)){
      if(Number(req.headers.get('content-length') || 0)>131072)return reply(413,'Request too large');
      body=await req.arrayBuffer();if(body.byteLength>131072)return reply(413,'Request too large');
    }
    const headers=new Headers({'apikey':serviceKey,'content-type':'application/json'});
    if(!serviceKey.startsWith('sb_secret_'))headers.set('authorization','Bearer '+serviceKey);
    for(const name of ['prefer','range','range-unit']){const value=req.headers.get(name);if(value)headers.set(name,value);}
    try {
      const upstream=await fetchImpl(projectUrl.replace(/\/$/,'')+'/rest/v1/'+resource+url.search,{method:req.method,headers,body,redirect:'error',signal:AbortSignal.timeout(20000)});
      const responseHeaders=new Headers({'cache-control':'no-store'});
      for(const name of ['content-type','content-range','preference-applied']){const value=upstream.headers.get(name);if(value)responseHeaders.set(name,value);}
      return new Response(upstream.body,{status:upstream.status,headers:responseHeaders});
    } catch {return reply(502,'Database connection failed');}
  };
}
