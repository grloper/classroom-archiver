/** The server on the person's own computer answers its own page only, and the sign-in takes only its own answer. */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { refuse, inside } from '../src/api/guard.js';
import { openCommand } from '../src/utils/openFile.js';
import { downloadDriveAttachment } from '../src/downloaders/driveDownloader.js';
import { safeSegment } from '../src/utils/paths.js';
import { startLoopbackReceiver } from '../src/auth/loopback.js';
import { writePrivateJson, closePrivateFiles } from '../src/utils/privateFile.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'archiver-'));
let server;
let port;

function ask(address, { method = 'GET', headers = {}, body, at = port } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: at, path: address, method, headers, agent: false }, (response) => {
      let text = '';
      response.on('data', (d) => { text += d; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

before(async () => {
  port = await new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port: free } = probe.address(); probe.close(() => resolve(free)); });
  });
  server = spawn(process.execPath, [fileURLToPath(new URL('../src/api/server.js', import.meta.url))], {
    cwd: home, env: { ...process.env, API_PORT: String(port), API_HOST: '127.0.0.1' }, stdio: 'ignore'
  });
  for (let i = 0; i < 100; i += 1) {
    if (await ask('/health').then((r) => r.status === 200, () => false)) return;
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
  throw new Error('The server did not start.');
});

after(() => {
  server.kill();
  fs.rmSync(home, { recursive: true, force: true });
});

test('the server answers its own page and programs on this computer', async () => {
  const own = `http://127.0.0.1:${port}`;
  const page = await ask('/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal((await ask('/courses')).status, 200);
  const saved = await ask('/selection', { method: 'PUT', headers: { origin: own, 'content-type': 'application/json' }, body: '{"selection_mode":"explicit"}' });
  assert.equal(saved.status, 200);
  assert.match((await ask('/selection')).text, /explicit/);
});

test('the server refuses other websites, whichever way they ask', async () => {
  for (const headers of [
    { origin: 'https://other.example' }, { origin: 'null' }, { origin: `http://127.0.0.1:${port + 1}` },
    { host: `other.example:${port}` }, { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' }, { 'sec-fetch-site': 'same-site' }
  ]) {
    for (const [method, address] of [['GET', '/courses'], ['GET', '/db/files'], ['POST', '/open'], ['DELETE', '/db/reset'], ['POST', '/plan/refresh'], ['OPTIONS', '/selection']]) {
      const answer = await ask(address, { method, headers });
      assert.equal(answer.status, 403, `${method} ${address} ${JSON.stringify(headers)}`);
      assert.equal(answer.headers['access-control-allow-origin'], undefined);
    }
  }
});

test('odd and oversized requests do not stop the server', async () => {
  await ask('//');
  await ask('/%');
  await ask('/..%2f..%2fserver.js');
  await ask('/selection', { method: 'PUT', body: Buffer.alloc(6 * 1024 * 1024, 97) }).catch(() => {});
  assert.equal((await ask('/health')).status, 200);
});

test('who may ask', () => {
  const here = { host: '127.0.0.1', port: 4317 };
  const get = (headers, url = '/') => refuse({ method: 'GET', url, headers }, here);
  assert.equal(get({ host: 'localhost:4317' }), null);
  assert.equal(get({ host: '[::1]:4317' }), null);
  assert.equal(get({ host: 'localhost' }), 'unknown_host');
  assert.equal(get({}), 'unknown_host');
  const link = { host: 'localhost:4317', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
  assert.equal(get(link), null, 'a link in the guide may open the page');
  assert.equal(get(link, '/courses'), 'other_website');
  assert.equal(get({ ...link, 'sec-fetch-dest': 'iframe' }), 'other_website');
  assert.equal(get(link, '/?from=guide'), null);
  assert.equal(get(link, '/courses?/'), 'other_website');
  const open = { host: '0.0.0.0', port: 4317 };
  assert.equal(refuse({ method: 'GET', url: '/', headers: { host: '192.0.2.7:4317' } }, open), null);
  assert.equal(refuse({ method: 'GET', url: '/', headers: { host: 'other.example:4317' } }, open), 'unknown_host');
});

test('only files of the archive are opened, and never a program', () => {
  assert.equal(inside('/data/out', '../secret.txt'), null);
  assert.equal(inside('/data/out', '../out-of-it/x'), null);
  assert.equal(inside('/data/out', '/etc/passwd'), null);
  assert.equal(inside('/data/out', 'courses/a.pdf'), path.resolve('/data/out/courses/a.pdf'));
  assert.deepEqual(openCommand('/x/Summary.PDF', 'linux').args, ['/x/Summary.PDF']);
  for (const name of ['a.exe', 'a.pdf.bat', 'a.html', 'a.lnk', 'a.url', 'a.docm', 'a']) {
    assert.deepEqual(openCommand(`/x/${name}`, 'linux').args, ['/x'], name);
    assert.deepEqual(openCommand(`/x/${name}`, 'darwin').args, ['-R', `/x/${name}`], name);
  }
  const windows = openCommand('/x/Ann’s;calc;$(calc) `x`.pdf', 'win32');
  assert.ok(!windows.args.join(' ').includes('calc'), 'a name is never part of the command');
  assert.equal(windows.env.ARCHIVE_FILE, '/x/Ann’s;calc;$(calc) `x`.pdf');
});

test('the sign-in takes only the answer to its own question', async () => {
  const receiver = await startLoopbackReceiver();
  const { port: at } = new URL(receiver.redirectUri);
  let code = null;
  const waiting = receiver.waitForCode().then((c) => { code = c; });
  for (const address of ['/?code=other', '/oauth2callback?code=other', '/oauth2callback?code=other&state=guess', '/oauth2callback?error=denied', '//', `/other?code=other&state=${receiver.state}`]) {
    assert.equal((await ask(address, { at })).status, 404, address);
  }
  assert.equal(code, null);
  assert.equal((await ask(`/oauth2callback?code=mine&state=${receiver.state}`, { at })).status, 200);
  await waiting;
  assert.equal(code, 'mine');
  assert.equal(receiver.challenge, crypto.createHash('sha256').update(receiver.verifier).digest('base64url'));
  assert.ok(receiver.state.length > 40 && receiver.verifier.length > 40 && receiver.state !== receiver.verifier);
});

test('a refusal of the person ends the sign-in', async () => {
  const receiver = await startLoopbackReceiver();
  const { port: at } = new URL(receiver.redirectUri);
  await ask(`/oauth2callback?error=access_denied&state=${receiver.state}`, { at });
  await assert.rejects(receiver.waitForCode(), /access_denied/);
});

test('sign-ins are saved for the owner only', async () => {
  const file = path.join(home, 'sessions', 'made-up.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}', { mode: 0o644 });
  await writePrivateJson(file, { made: 'up' });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { made: 'up' });
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.includes('made-up')), ['made-up.json']);
});

test('sign-ins of an earlier version are closed when the program starts', async () => {
  const old = { sessionsDir: path.join(home, 'old'), credentialsDir: path.join(home, 'old'), dbPath: path.join(home, 'none.db') };
  fs.mkdirSync(old.sessionsDir, { mode: 0o755 });
  fs.writeFileSync(path.join(old.sessionsDir, 'token.json'), '{}', { mode: 0o644 });
  await closePrivateFiles({ rootDir: home, paths: old, google: { tokenPath: path.join(old.sessionsDir, 'token.json') } });
  if (process.platform === 'win32') return;
  assert.equal(fs.statSync(old.sessionsDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(old.sessionsDir, 'token.json')).mode & 0o777, 0o600);
});

test('attachments with one name are both kept, also when they arrive together', async () => {
  const outputRoot = path.join(home, 'out');
  const activeConfig = { maxRetries: 0, paths: { outputRoot } };
  const drive = (name) => ({ files: {
    get: async ({ fileId, alt }) => {
      if (!alt) return { data: { id: fileId, name, mimeType: 'text/plain' } };
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      if (fileId === 'broken') return { data: Readable.from((async function* () { yield 'x'; throw new Error('dropped'); })()) };
      return { data: Readable.from([Buffer.from(`content of ${fileId}`)]) };
    }
  } });
  const get = (id, name) => downloadDriveAttachment({ drive: drive(name), attachment: { id, file_id: id }, destinationDir: path.join(outputRoot, 'item'), activeConfig });
  const results = await Promise.allSettled([get('1', 'image.txt'), get('2', 'image.txt'), get('broken', 'image.txt'), get('3', 'image.txt.part'), get('4', 'image.txt')]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
  const saved = results.filter((r) => r.value).map((r) => fs.readFileSync(path.join(outputRoot, r.value.local_path), 'utf8'));
  assert.deepEqual(saved, ['content of 1', 'content of 2', 'content of 3', 'content of 4']);
  assert.equal(fs.readdirSync(path.join(outputRoot, 'item')).length, 4, 'nothing is left of the failed one');
});

test('a download that is stopped halfway leaves nothing under the real name', async () => {
  const outputRoot = path.join(home, 'halfway');
  let going;
  const drive = { files: { get: async ({ alt }) => (alt
    ? { data: Readable.from((async function* () { yield 'x'; await new Promise((resolve) => { going = resolve; }); yield 'y'; })()) }
    : { data: { id: '1', name: 'Exam.pdf', mimeType: 'application/pdf' } }) } };
  const saving = downloadDriveAttachment({ drive, attachment: { id: '1', file_id: '1' }, destinationDir: outputRoot, activeConfig: { maxRetries: 0, paths: { outputRoot } } });
  while (!going) await new Promise((resolve) => { setTimeout(resolve, 5); });
  assert.deepEqual(fs.readdirSync(outputRoot).filter((name) => !name.startsWith('.')), []);
  going();
  assert.equal((await saving).local_path, 'Exam.pdf');
  assert.deepEqual(fs.readdirSync(outputRoot), ['Exam.pdf']);
});

test('long names in any language can be saved', async () => {
  const outputRoot = path.join(home, 'long');
  for (const name of [`שיעור 1. ${'סיכום ארוך מאוד '.repeat(20)}`, `${'한국어 수업 자료 '.repeat(30)}.pdf`, `${'中'.repeat(200)}.docx`]) {
    const drive = { files: { get: async ({ alt }) => ({ data: alt ? Readable.from(['content']) : { id: '1', name, mimeType: 'text/plain' } }) } };
    const saved = await downloadDriveAttachment({ drive, attachment: { id: '1', file_id: '1' }, destinationDir: outputRoot, activeConfig: { maxRetries: 0, paths: { outputRoot } } });
    assert.ok(fs.existsSync(path.join(outputRoot, saved.local_path)));
    if (/\.(pdf|docx)$/.test(name)) assert.equal(path.extname(saved.local_path), path.extname(name));
  }
});

test('names from a class are safe on every computer', () => {
  assert.equal(safeSegment('con.txt'), 'con_.txt');
  assert.equal(safeSegment('course.json'), 'course_.json');
  assert.equal(safeSegment('a\u202Efdp.exe'), 'a fdp.exe');
  assert.equal(safeSegment('..'), 'untitled');
  assert.doesNotMatch(safeSegment(`${'a'.repeat(119)}. b`), /[. ]$/);
});
