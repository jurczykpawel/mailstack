import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { d1Account, d1Query, migrateWorker, remoteStore } from '../scripts/worker-schema.ts';
import { createSqliteStore } from '../src/core/store/sqlite';
import { readFileSync } from 'node:fs';
import type { ExtensionMigration } from '../src/core/ext-migrations';

const migrations: ExtensionMigration[] = [{ version: 1, name: 'callbacks', up: async db => {
  await db.schema.createTable('ext_pro_callbacks').ifNotExists().addColumn('id', 'text', c => c.primaryKey()).execute();
} }, { version: 2, name: 'request_key', up: async db => {
  await db.schema.alterTable('ext_pro_callbacks').addColumn('request_key', 'text').execute();
  await db.schema.createIndex('ext_pro_request_key').ifNotExists().on('ext_pro_callbacks').column('request_key').execute();
} }];
const snapshot = (db: Database.Database) => db.prepare("select type,name,sql from sqlite_master where name not like 'sqlite_%' order by type,name").all().map(row => {
  const r = row as { type: string; name: string; sql: string };
  return { ...r, sql: r.sql.toLowerCase().replaceAll('"', '').replace(/\s+/g, '') };
});

it.each([false, true])('upgrades a partial database and adopts existing columns: %s', async hasColumn => {
  const db = new Database(':memory:'), fresh = new Database(':memory:');
  const query = (db: Database.Database) => async (text: string) => {
    const parts = text.split(';').map(s => s.trim()).filter(Boolean);
    return db.transaction(() => parts.map(s => {
      const stmt = db.prepare(s);
      return stmt.reader ? { success: true, results: stmt.all(), meta: { changes: 0 } } : { success: true, results: [], meta: { changes: stmt.run().changes } };
    }))();
  };
  const pro = { CACHE_SCHEMA: 'create table if not exists pro_license_cache(id text primary key,json text not null)', workerMigrations: () => ({ name: 'pro', migrations }) };
  const store = remoteStore(query(db)), other = createSqliteStore(fresh);
  try {
    db.exec(readFileSync('test/fixtures/schema-initial.sql', 'utf8'));
    db.exec(`create table ext_pro_callbacks(id text primary key${hasColumn ? ',request_key text' : ''}); insert into ext_pro_callbacks(id) values('demo')`);
    if (hasColumn) db.exec("update ext_pro_callbacks set request_key='saved'");
    db.exec("insert into resend_jobs(id,message_id,root,actor,token,state,created_at,expires_at) values('demo','msg','msg','demo','token','pending',1,2)");
    db.exec('drop table contents');
    await migrateWorker(store, pro);
    await migrateWorker(other, pro);
    expect(snapshot(db)).toEqual(snapshot(fresh));
    expect(db.prepare('select strategy,payload_mac from resend_jobs').get()).toEqual({ strategy: 'replay', payload_mac: null });
    expect(db.prepare('select * from ext_pro_callbacks').get()).toEqual({ id: 'demo', request_key: hasColumn ? 'saved' : null });
    const before = snapshot(db);
    await migrateWorker(store, pro);
    expect(snapshot(db)).toEqual(before);
    expect(db.prepare('pragma quick_check').get()).toEqual({ quick_check: 'ok' });
  } finally { await store.db.destroy(); await other.db.destroy(); db.close(); }
});

describe('D1 HTTP transport', () => {
  const url = 'https://api.example/accounts/acc/d1/database/db/query';
  const reply = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status }));
  it('posts the whole multi-statement text once and returns the per-statement results', async () => {
    const result = [{ success: true, results: [{ a: 1 }], meta: { changes: 0 } }, { success: true, results: [], meta: { changes: 2 } }];
    const fetcher = reply(200, { success: true, errors: [], result });
    expect(await d1Query(url, { authorization: 'Bearer t' }, fetcher)('select 1;\ninsert into x values (1)')).toEqual(result);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [target, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(target).toBe(url);
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ authorization: 'Bearer t', 'content-type': 'application/json' });
    expect(JSON.parse(init.body as string)).toEqual({ sql: 'select 1;\ninsert into x values (1)' });
  });
  it.each([[400, { success: false, errors: [{ message: 'SQLITE_ERROR: no such table' }] }], [200, { success: false, errors: [] }],
    [200, { success: true }], [502, 'bad gateway']])('refuses a failed request (%s)', async (status, body) => {
    await expect(d1Query(url, {}, reply(status, body))('select 1')).rejects.toThrow(/D1 query failed/);
  });
  it('a failed statement in the middle stops the migration with nothing after it', async () => {
    const db = new Database(':memory:'), seen: string[] = [];
    const fetcher = vi.fn(async (_: string, init: RequestInit) => {
      const { sql } = JSON.parse(init.body as string) as { sql: string };
      seen.push(sql);
      if (sql.includes('CREATE TABLE IF NOT EXISTS jobs')) return new Response(JSON.stringify({ success: false, errors: [{ message: 'boom' }] }), { status: 400 });
      const parts = sql.split(';').map(s => s.trim()).filter(Boolean);
      const result = db.transaction(() => parts.map(s => { const st = db.prepare(s); return st.reader ? { success: true, results: st.all(), meta: { changes: 0 } } : { success: true, results: [], meta: { changes: st.run().changes } }; }))();
      return new Response(JSON.stringify({ success: true, result }));
    });
    const store = remoteStore(d1Query(url, {}, fetcher));
    try {
      await expect(migrateWorker(store)).rejects.toThrow(/boom/);
      expect(seen.at(-1)).toContain('CREATE TABLE IF NOT EXISTS jobs');
      expect(db.prepare("select count(*) n from sqlite_master where name = 'jobs'").get()).toEqual({ n: 0 });
    } finally { await store.db.destroy(); db.close(); }
  });
  it('selects the configured account, or the only account of the credentials', async () => {
    const none = vi.fn();
    expect(await d1Account('https://api.example', {}, none, 'configured')).toBe('configured');
    expect(none).not.toHaveBeenCalled();
    expect(await d1Account('https://api.example', {}, reply(200, { success: true, result: [{ id: 'only' }] }))).toBe('only');
    for (const fetcher of [reply(200, { success: true, result: [{ id: 'a' }, { id: 'b' }] }), reply(200, { success: true, result: [] }), reply(403, { success: false })])
      await expect(d1Account('https://api.example', {}, fetcher)).rejects.toThrow(/CLOUDFLARE_ACCOUNT_ID/);
  });
});
