import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadEnv } from './env.ts';
import { CONFIG_JSON } from '../src/core/config/bundled.ts';
import { d1Account, d1Query, migrateWorker, remoteStore } from './worker-schema.ts';

if (process.argv[2] !== '--remote') throw new Error('Usage: node scripts/migrate-worker.ts --remote');
const env = loadEnv(process.cwd()), config = JSON.parse(CONFIG_JSON);
const pro = env.MAILSTACK_PRO_PATH ? await import(pathToFileURL(resolve(env.MAILSTACK_PRO_PATH, 'src/worker.ts')).href) : undefined;
const entry = config.extensions?.find((e: { module: string }) => e.module === 'mailstack-pro');
if (entry && !pro) throw new Error('The configuration requires Mailstack Pro');
const database = env.MAILSTACK_D1_ID?.trim();
if (!database) throw new Error('MAILSTACK_D1_ID must name the D1 database of the deployment');
// The credentials wrangler deploys with (API token, API key or the OAuth login); one process instead of one per query.
const auth = JSON.parse(execFileSync('npx', ['wrangler', 'auth', 'token', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
if (!auth.token && !(auth.key && auth.email)) throw new Error('wrangler auth token returned no usable credentials');
const headers: Record<string, string> = auth.token ? { authorization: `Bearer ${auth.token}` } : { 'x-auth-key': auth.key, 'x-auth-email': auth.email };
const base = env.CLOUDFLARE_API_BASE_URL?.trim() || 'https://api.cloudflare.com/client/v4';
const account = await d1Account(base, headers, fetch, env.CLOUDFLARE_ACCOUNT_ID?.trim());
const store = remoteStore(d1Query(`${base}/accounts/${account}/d1/database/${database}/query`, headers));
try { await migrateWorker(store, entry ? pro : undefined, entry?.options); }
finally { await store.db.destroy(); }
