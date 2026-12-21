import { AsyncLocalStorage } from 'node:async_hooks';
import { gzipSync, gunzipSync } from 'node:zlib';
import { get, head, put, BlobPreconditionFailedError } from '@vercel/blob';
import { sqliteAdapter, migrations } from './db.js';

export const context = new AsyncLocalStorage();
export const tables = ['schema_version','users','sessions','categories','slides','assets','screens','settings','publications','audit'];
export const live = 'state/lumen-v2.gz';
function options() {
  const token = process.env.STATE_BLOB_READ_WRITE_TOKEN;
  if (!token || token === process.env.BLOB_READ_WRITE_TOKEN) throw Error('Private storage required');
  return { token, access:'private' };
}

export async function read(path = live) {
  const file = await get(path, { ...options(), useCache:false });
  if (!file) return null;
  const bytes = Buffer.from(await new Response(file.stream).arrayBuffer());
  return { bytes, etag:file.blob.etag };
}

export async function save(path, bytes, etag) {
  // Large responses may carry a weak HTTP ETag. If-Match requires the
  // storage ETag for the *same* version we read, never an unrelated newer one.
  if (etag?.startsWith('W/')) {
    const metadata = await head(path, { token:options().token });
    if (!metadata.etag || metadata.etag !== etag.slice(2)) {
      throw new BlobPreconditionFailedError();
    }
    etag = metadata.etag;
  }
  return put(path, bytes, {
    ...options(), contentType:'application/octet-stream', addRandomSuffix:false,
    allowOverwrite:!!etag, ...(etag ? { ifMatch:etag } : {})
  });
}

// SQL runs only in request-local RAM. Persist sequence counters even after deletions.
export async function restore(data) {
  const adapter = await sqliteAdapter(':memory:');
  const d = adapter.raw;
  try {
    const schema = migrations('sqlite');
    if (data.schema_version?.[0]?.v !== schema.length) throw Error('Unexpected schema');
    d.exec('CREATE TABLE schema_version(v INTEGER NOT NULL)');
    for (const group of schema) for (const sql of group) d.exec(sql);
    for (const name of tables) {
      const cols = d.prepare('PRAGMA table_info('+name+')').all().map(c=>c.name);
      const insert = d.prepare('INSERT INTO '+name+' VALUES ('+cols.map(()=>'?').join(',')+')');
      for (const row of data[name]) {
        if (Object.keys(row).length !== cols.length) throw Error('Unexpected columns in '+name);
        insert.run(...cols.map(k=>row[k]));
      }
    }
    for (const {name,seq} of data.sequences || []) {
      d.prepare('DELETE FROM sqlite_sequence WHERE name=?').run(name);
      d.prepare('INSERT INTO sqlite_sequence(name,seq) VALUES (?,?)').run(name,seq);
    }
    const changes = () => d.prepare('SELECT total_changes() n').get().n;
    const initial = changes();
    return {...adapter, dialect:'blob', dirty:()=>changes() !== initial, after:[]};
  } catch (e) { d.close(); throw e; }
}

export function snapshot(d) {
  const data = Object.fromEntries(tables.map(t=>[t,d.prepare('SELECT * FROM '+t).all()]));
  data.sequences = d.prepare('SELECT * FROM sqlite_sequence').all();
  return gzipSync(JSON.stringify(data));
}

export async function transaction(work, path = live) {
  const file = await read(path);
  if (!file?.etag) throw Error('Missing verified state');
  const a = await restore(JSON.parse(gunzipSync(file.bytes)));
  try {
    const ok = await context.run(a, work);
    if (!ok) return;
    if (a.dirty()) await save(path, snapshot(a.raw), file.etag);
    for (const task of a.after) await task().catch(()=>console.warn('Media cleanup pending'));
  } finally { a.raw.close(); }
}

// Hold response headers (including login cookies) until the conditional write succeeds.
export async function handleBlob(req,res,handler,path = live) {
  const headers = new Map();
  let status, body;
  const pending = {
    setHeader(k,v){ headers.set(k,v); }, getHeader(k){ return headers.get(k); },
    writeHead(code,h){ status=code; for(const [k,v] of Object.entries(h||{})) headers.set(k,v); },
    end(value){ body=value; }, get headersSent(){ return !!status; }
  };
  try {
    let retryLogin;
    for (let attempt = 0; ; attempt++) {
      try {
        await transaction(async ()=>{
          if (retryLogin) await retryLogin();
          else await handler(req,pending);
          if (!status) throw Error('Incomplete response');
          if (status === 302 && !retryLogin) retryLogin = context.getStore().retryLogin;
          return status < 400;
        },path);
        break;
      } catch (e) {
        if (!(e instanceof BlobPreconditionFailedError) || !retryLogin || attempt >= 5) throw e;
        // Keep security headers and the OIDC cookie deletion, discard the uncommitted session.
        const cookies = headers.get('Set-Cookie') || [];
        headers.set('Set-Cookie', cookies.filter(c=>c.includes('Max-Age=0;') || c.endsWith('Max-Age=0')));
        headers.delete('Location');
        status = body = undefined;
        await new Promise(resolve=>setTimeout(resolve, 25 * 2 ** attempt + Math.random()*50));
      }
    }
    res.writeHead(status,Object.fromEntries(headers));
    res.end(body);
  } catch(e) {
    const conflict = e instanceof BlobPreconditionFailedError;
    console.error('[state]',e.constructor.name);
    if (conflict && req._path === '/auth/callback') {
      res.writeHead(302, { Location:'/login?error=busy', 'Cache-Control':'no-store' });
      return res.end();
    }
    res.writeHead(conflict ? 409 : 503, {'Content-Type':'application/json','Cache-Control':'no-store'});
    res.end(JSON.stringify({error: conflict ? 'הנתונים השתנו. רעננו ונסו שוב.' : 'Storage unavailable'}));
  }
}


export async function dailyBackup() {
  const store = context.getStore();
  if (!store) return;
  const path = 'backups/day-'+new Date().getUTCDate()+'.gz';
  const old = await read(path);
  const bytes = snapshot(store.raw);
  await save(path,bytes,old?.etag);
  if (!(await read(path))?.bytes.equals(bytes)) throw Error('Backup verification failed');
}
