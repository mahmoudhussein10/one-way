import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import router from './api/router.js';

test('rewritten serverless routes preserve method checks and security headers',async()=>{
  const req={method:'GET',url:'/api/router?__route=admin%2Fsession',query:{__route:'admin/session'},headers:{host:'localhost'}};
  const res={headers:{},setHeader(k,v){this.headers[k.toLowerCase()]=v;},end(s){this.text=s;}};
  await router(req,res);assert.equal(res.statusCode,405);assert.equal(res.headers.allow,'POST, DELETE');assert.ok(res.headers['content-security-policy']);assert.equal(req.url,'/api/admin/session');
});
test('Vercel explicitly builds one function and only allowlisted public static files',async()=>{
  const config=JSON.parse(await readFile('vercel.json','utf8'));
  assert.deepEqual(config.builds.filter(b=>b.use==='@vercel/node').map(b=>b.src),['api/router.js']);
  assert.ok(config.builds.filter(b=>b.use==='@vercel/static').every(b=>['*.html','*.css','*.js','*.png','images/**/*.{png,jpg,jpeg,webp,avif}'].includes(b.src)));
  assert.ok(config.rewrites.some(r=>r.source==='/api/:path*'));
});
