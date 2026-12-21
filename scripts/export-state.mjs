// Run once during a write freeze, from a staged production build only.
import { neon } from '@neondatabase/serverless';
import { gzipSync, gunzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { live, tables, read, save, restore, snapshot } from '../server/state.js';

const prior = await read('state/lumen-v1.gz'); if(prior) console.log('Prior state tables',Object.entries(JSON.parse(gunzipSync(prior.bytes))).map(([k,v])=>[k,v.length]));
if (await read(live)) throw Error('Destination already initialized');
if (!process.env.SESSION_SECRET) throw Error('SESSION_SECRET required');
const sql = neon(process.env.DATABASE_URL);
const sequences = ['users','categories','slides','assets','screens','publications','audit'];
const seqQuery = sequences.map(name=>"SELECT '"+name+"' AS name, last_value AS seq FROM "+name+"_"+(name==='publications'?'version':'id')+"_seq").join(' UNION ALL ');
async function capture(){
  try {
    const queries = tables.map(t=>sql.query('SELECT * FROM '+t+' ORDER BY 1'));
    queries.push(sql.query(seqQuery));
    const rows = await sql.transaction(queries, {isolationLevel:'RepeatableRead', readOnly:true});
    return Object.fromEntries([...tables,'sequences'].map((t,i)=>[t,rows[i]]));
  } catch(e) {
    throw Error(/quota|limit|402/i.test(e.message) ? 'Source quota exceeded' : 'Source unavailable');
  }
}
const data = await capture();
console.log('Source counts',Object.fromEntries(tables.map(t=>[t,data[t].length])));
assert(data.screens.length && data.slides.length && data.users.length);
async function verified(path,bytes){
  await save(path,bytes);
  assert((await read(path)).bytes.equals(bytes),'Read-back mismatch');
}
await verified('migration/source-'+Date.now()+'.gz',gzipSync(JSON.stringify(data)));
const a = await restore(data);
const bytes = snapshot(a.raw);
a.raw.close();
const copy = JSON.parse(gunzipSync(bytes));
for (const t of [...tables,'sequences']) {
  const sort = rows=>rows.map(row=>JSON.stringify(Object.keys(row).sort().map(k=>[k,String(row[k]),row[k]===null]))).sort();
  if(JSON.stringify(sort(copy[t]))!==JSON.stringify(sort(data[t]))) throw Error('Mismatch in '+t);
}
if(JSON.stringify(await capture())!==JSON.stringify(data)) throw Error('Source changed, freeze writes before retrying');
await verified(live,bytes);
console.log('Verified private state');
