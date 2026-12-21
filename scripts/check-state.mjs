import { handler } from '../server/app.js';
import {handleBlob,live,tables,restore,save,read,snapshot,transaction} from '../server/state.js';
import { db } from '../server/db.js';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { del, BlobPreconditionFailedError } from '@vercel/blob';
const path = 'verification/'+randomUUID()+'.gz';
const fixture = Object.fromEntries(tables.map(t=>[t,[]]));
fixture.schema_version=[{v:2}];
const a = await restore(fixture);
a.raw.exec("INSERT INTO screens(name,key,created_at) VALUES ('test','test',0)");
const bytes = snapshot(a.raw);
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
  console.log('Private storage verification passed');
} finally { await del(result.url,{token:process.env.STATE_BLOB_READ_WRITE_TOKEN}); }
