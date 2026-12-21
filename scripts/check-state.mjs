import { context } from '../server/state.js';
import { setCookie,redirect } from '../server/http.js';
import { createSession,getUser } from '../server/auth.js';
import { handler } from '../server/app.js';
import {handleBlob,live,tables,restore,save,read,snapshot,transaction} from '../server/state.js';
import { db } from '../server/db.js';
import { randomBytes, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { del, BlobPreconditionFailedError } from '@vercel/blob';
const path = 'verification/'+randomUUID()+'.gz';
const fixture = Object.fromEntries(tables.map(t=>[t,[]]));
fixture.schema_version=[{v:2}];
const a = await restore(fixture);
a.raw.exec("INSERT INTO screens(name,key,created_at) VALUES ('test','test',0)");
// Match the size of production responses that receive weak HTTP ETags.
a.raw.prepare("INSERT INTO audit(ts,action,details) VALUES(0,'fixture',?)").run(randomBytes(32768).toString('base64'));
const bytes = snapshot(a.raw);
assert(bytes.length > 24000);
a.raw.close();
assert.notEqual(path,live);
const result=await save(path,bytes);
try {
  assert(result.url.includes('.private.blob.vercel-storage.com'));
  assert((await read(path)).bytes.equals(bytes));
  await assert.rejects(transaction(async()=>{
    await db.run("UPDATE screens SET name='stale'");
    await transaction(async()=>{
      await db.run("UPDATE screens SET name='new'");
      return true;
    },path);
    return true;
  },path), BlobPreconditionFailedError);
  await transaction(async()=>assert.equal((await db.get('SELECT name FROM screens')).name,'new'),path);
  const res = {writeHead(code){this.code=code;},end(body){this.body=body;}};
  await handleBlob({method:'GET',url:'/healthz',headers:{}},res,handler,path);
  assert.equal(res.code,200);
  assert.equal(JSON.parse(res.body).db,'blob');
  // Force a real ETag conflict after issuing a session cookie, before commit.
  const request = {headers:{},socket:{},_path:'/auth/callback'};
  let exchanges=0, writes=0;
  const loginRes = {writeHead(code,h){this.code=code;this.headers=h;},end(){}};
  await handleBlob(request,loginRes,async(req,out)=>{
    exchanges++;
    setCookie(out,'emtv_oidc','',{path:'/auth',maxAge:0});
    const finish = async()=>{
      writes++;
      await db.run("INSERT INTO users(id,email,created_at) VALUES(1,'fixture@example.invalid',0)");
      await createSession(out,req,1);
      if(writes===1) await transaction(async()=>{
        await db.run('UPDATE screens SET last_seen=1234');
        return true;
      },path);
      redirect(out,'/admin/');
    };
    context.getStore().retryLogin=finish;
    await finish();
  },path);
  assert.equal(loginRes.code,302);
  assert.equal(exchanges,1);
  assert.equal(writes,2);
  const cookies=loginRes.headers['Set-Cookie'];
  assert.equal(cookies.length,2);
  assert(cookies[0].startsWith('emtv_oidc=;'));
  await transaction(async()=>{
    assert.equal((await db.get('SELECT last_seen FROM screens')).last_seen,1234);
    assert.equal((await db.get('SELECT count(*) n FROM sessions')).n,1);
    const user=await getUser({headers:{cookie:cookies[1].split(';')[0]}});
    assert.equal(user.id,1);
  },path);
  console.log('SSO session conflict recovery passed');
} finally { await del(result.url,{token:process.env.STATE_BLOB_READ_WRITE_TOKEN}); }
