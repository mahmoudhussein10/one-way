// Restore a local encrypted application-table snapshot to a disposable loopback
// database. Never accepts hosted credentials and never logs row contents or keys.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { Client } from 'pg';

const prefix=process.argv[2];
if(!prefix || !prefix.replaceAll('\\','/').startsWith('.recovery/')) throw Error('Expected an ignored .recovery/ backup prefix');
const envelope=JSON.parse(fs.readFileSync(prefix+'.enc.json','utf8'));
const key=fs.readFileSync(prefix+'.key');
const decipher=crypto.createDecipheriv('aes-256-gcm',key,Buffer.from(envelope.iv,'base64'));
decipher.setAuthTag(Buffer.from(envelope.tag,'base64'));
const plaintext=Buffer.concat([decipher.update(Buffer.from(envelope.data,'base64')),decipher.final()]).toString('utf8');
const backup=JSON.parse(plaintext);
if(backup.project_id!=='bqfcjtrtjunbdlgminlq' || backup.tables.length!==4)throw Error('Unexpected backup target');
const expectedNames=['bridge_results','bridge_tasks','supervisor_reports','supervisor_reviews'];
if(JSON.stringify(backup.tables.map(t=>t.name).sort())!==JSON.stringify(expectedNames))throw Error('Unexpected backup table names');
const password=fs.readFileSync('.local/postgres-password','utf8').trim();
const localConfig={host:'127.0.0.1',port:55432,user:'oneway_test',password};
const admin=new Client({...localConfig,database:'postgres'});await admin.connect();
const database='oneway_backup_verify_'+crypto.randomBytes(6).toString('hex');
const ident=s=>'"'+s.replaceAll('"','""')+'"';
await admin.query(`create database ${ident(database)}`);
const client=new Client({...localConfig,database});await client.connect();
const results=[];
try {
  await client.query("set time zone 'UTC'");
  for(const table of backup.tables){
    if(table.triggers.length || table.policies.length)throw Error('Restore verifier requires explicit trigger/policy support before proceeding');
    const columns=table.columns.map(c=>`${ident(c.name)} ${c.type}${c.default?' default '+c.default:''}${c.not_null?' not null':''}`).join(',');
    await client.query(`create table public.${ident(table.name)} (${columns})`);
  }
  for(const table of backup.tables) {
    for(const constraint of table.constraints.filter(c=>c.type!=='f'))await client.query(`alter table public.${ident(table.name)} add constraint ${ident(constraint.name)} ${constraint.definition}`);
    for(const index of table.indexes.filter(i=>!i.constraint))await client.query(index.definition);
    await client.query(`insert into public.${ident(table.name)} select * from jsonb_populate_recordset(null::public.${ident(table.name)}, $1::jsonb)`,[JSON.stringify(table.rows)]);
  }
  for(const table of backup.tables){
    for(const constraint of table.constraints.filter(c=>c.type==='f'))await client.query(`alter table public.${ident(table.name)} add constraint ${ident(constraint.name)} ${constraint.definition}`);
    if(table.rls)await client.query(`alter table public.${ident(table.name)} enable row level security`);
    if(table.force_rls)await client.query(`alter table public.${ident(table.name)} force row level security`);
    const {rows:[row]}=await client.query(`select count(*)::int as count, md5(coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text),'[]'::jsonb)::text) as md5 from public.${ident(table.name)} t`);
    if(row.count!==table.rows.length || row.md5!==backup.data_md5[table.name])throw Error('Restored data does not match source fingerprint: '+table.name);
    results.push({table:table.name,rows:row.count,sourceFingerprintMatches:true,constraintsRestored:table.constraints.length,indexesRestored:table.indexes.length});
  }
  let bootstrap;
  if(process.argv.includes('--check-bootstrap')) {
    // Local-only Auth fixture; never installed on Supabase. This validates SQL
    // compatibility, not Supabase Auth signup/login/JWT issuance.
    await client.query("create schema auth; create table auth.users(id uuid primary key); create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;");
    const before=await client.query("select relname,relacl::text as acl from pg_class where oid=any($1::regclass[]) order by relname",[expectedNames.map(n=>'public.'+n)]);
    await client.query('begin');
    try{await client.query(fs.readFileSync('supabase/shared-project-bootstrap.sql','utf8'));await client.query(fs.readFileSync('supabase/shared-project-hardening.sql','utf8'));await client.query('commit');}
    catch(error){await client.query('rollback');throw error;}
    const {rows:[counts]}=await client.query("select (select count(*)::int from pg_tables where schemaname='public') as tables,(select count(*)::int from pg_tables where schemaname='public' and rowsecurity) as rls,(select count(*)::int from pg_policies where schemaname='public') as policies");
    if(counts.tables!==21 || counts.rls!==21 || counts.policies!==32)throw Error('Unexpected shared bootstrap schema counts');
    const after=await client.query("select relname,relacl::text as acl from pg_class where oid=any($1::regclass[]) order by relname",[expectedNames.map(n=>'public.'+n)]);
    if(JSON.stringify(before.rows)!==JSON.stringify(after.rows))throw Error('Bootstrap changed pre-existing table ACLs');
    for(const table of backup.tables){
      const {rows:[row]}=await client.query(`select md5(coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text),'[]'::jsonb)::text) as md5 from public.${ident(table.name)} t`);
      if(row.md5!==backup.data_md5[table.name])throw Error('Bootstrap changed pre-existing rows');
    }
    bootstrap={...counts,existingRowsPreserved:true,existingTableAclsPreserved:true,auth:'local fixture only'};
  }
  const report={project:backup.project_id,capturedAt:backup.captured_at,verifiedAt:new Date().toISOString(),encryptedFileSha256:crypto.createHash('sha256').update(fs.readFileSync(prefix+'.enc.json')).digest('hex'),tables:results,bootstrap,scope:'Application rows, column definitions, constraints, indexes and RLS restored; original ACL metadata retained in encrypted snapshot. Not a whole-project or Auth/Storage backup.'};
  fs.writeFileSync(prefix+'.verification.json',JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
} finally {
  await client.end();
  if(!/^oneway_backup_verify_[a-f0-9]{12}$/.test(database))throw Error('Unexpected scratch database name');
  await admin.query(`drop database ${ident(database)}`);
  await admin.end();
}
