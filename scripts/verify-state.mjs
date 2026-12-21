// Read-only production checks. Never log screen keys, user data or URLs.
import { read, restore } from '../server/state.js';
import { gunzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
const file = await read();
const data = JSON.parse(gunzipSync(file.bytes));
const a = await restore(data);
try {
  assert.equal(a.raw.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  assert.equal(a.raw.prepare('PRAGMA foreign_key_check').all().length,0);
  console.log('Verified counts', Object.fromEntries(Object.entries(data).map(([k,v])=>[k,v.length])));
  for(const s of data.screens){
    console.log('Screen id',s.id,'age seconds',s.last_seen ? Math.round((Date.now()-s.last_seen)/1000) : null);
  }
  console.log('Verified state bytes',file.bytes.length);
} finally { a.raw.close(); }
