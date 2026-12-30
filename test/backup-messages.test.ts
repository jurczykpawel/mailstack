import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';

// A minimal S3 endpoint that refuses every request with the status and code of the path's first segment.
const server = createServer((req, res) => {
  const [status, code] = req.url!.split('/')[1].split('?')[0].split('-');
  res.writeHead(Number(status), { 'content-type': 'application/xml' }).end(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>demo</Message></Error>`);
});
let endpoint = '';
beforeAll(async () => { await new Promise<void>(done => server.listen(0, '127.0.0.1', done)); endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; });
afterAll(() => { server.close(); });

const run = (script: string, env: Record<string, string>) => new Promise<{ status: number | null; stderr: string }>(done => {
  const child = spawn(process.execPath, [script], { env: { PATH: process.env.PATH, B2_ENDPOINT: endpoint, B2_KEY_ID: 'demo-id', B2_APP_KEY: 'demo-key', ...env } });
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('close', status => done({ status, stderr }));
});
const register = (env: Record<string, string>) => run('scripts/backup/init-register.mjs', { TOMBSTONE_REGISTRY_ID: 'demo-register-0001', ...env });
const names = { B2_KEY_ID_NAME: 'b2-register-id', B2_KEY_NAME: 'b2-register-key' };

it.each([
  ['403-SignatureDoesNotMatch', 'B2 rejected the key in b2-register-key. Create a new application key and paste it into that file.'],
  ['403-InvalidAccessKeyId', 'B2 does not know the key id in b2-register-id. Copy the keyID of the application key into that file.'],
  ['401-Unauthorized', 'B2 rejected the key in b2-register-key. Create a new application key and paste it into that file.'],
  ['404-NoSuchBucket', 'The bucket 404-NoSuchBucket does not exist or this key cannot see it. Check backup.bucket in plan.json and the bucket of that key.'],
  ['403-AccessDenied', 'The bucket 403-AccessDenied does not exist or this key cannot see it. Check backup.bucket in plan.json and the bucket of that key.'],
])('says in one sentence what to fix for %s', async (bucket, sentence) => {
  const result = await register({ B2_BUCKET: bucket, ...names });
  expect(result).toEqual({ status: 1, stderr: sentence + '\n' });
});

it('names the variables when no file names are given, and the endpoint when it cannot be reached', async () => {
  expect((await register({ B2_BUCKET: '403-SignatureDoesNotMatch' })).stderr).toContain('B2 rejected the key in B2_APP_KEY.');
  const unreachable = await register({ B2_BUCKET: 'demo', B2_ENDPOINT: 'http://127.0.0.1:1' });
  expect(unreachable).toEqual({ status: 1, stderr: 'Cannot reach B2 at http://127.0.0.1:1. Check backup.endpoint in plan.json.\n' });
});

it('keeps the status for answers the buyer cannot fix', async () => {
  expect((await register({ B2_BUCKET: '503-SlowDown' })).stderr).toBe('B2 GET failed: HTTP 503\n');
});

it('explains a refused key in the daily copy too', async () => {
  const result = await run('scripts/backup/export.mjs', { B2_BUCKET: '403-SignatureDoesNotMatch', B2_KEY_NAME: 'b2-backup-key',
    BACKUP_AGE_RECIPIENT: 'age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p', BACKUP_SOURCE: 'sqlite', BACKUP_SQLITE_DIR: 'test/fixtures/backup-source' });
  expect(result).toEqual({ status: 1, stderr: 'B2 rejected the key in b2-backup-key. Create a new application key and paste it into that file.\n' });
});
