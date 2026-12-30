/** Archives, share links and class items can come from anyone. What they may never do. */
import test from 'node:test';
import { ReadableStream } from 'node:stream/web';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { File } from 'node:buffer';

import { installPage } from '../testing/fake-dom.js';
import { hasUnknownAudience, decodeSharePayload, encodeSharePayload, makeArchive, makeShareable, normalizeArchive } from '../web/src/archive/format.js';
import { importFile, importFromUrl, checkAddress } from '../web/src/archive/importer.js';
import { exportZip, exportShareZip, buildInlineShareLink } from '../web/src/archive/exporter.js';
import { safeUrl, openLabel, isPrivateHost, archiveAddress } from '../web/src/util/links.js';
import { crc32 } from '../web/src/util/checksum.js';
import { safeFilename } from '../web/src/util/paths.js';
import { scrapeClassroom, LINKED_FILE } from '../web/src/scraper/scrapeEngine.js';
import { normalizeAnnouncement, extractDriveFileId } from '../web/src/scraper/normalize.js';
import { extractDriveFileId as engineDriveFileId } from '../src/parsers/classroom.js';
import { googleFetch } from '../web/src/scraper/googleFetch.js';
import { fetchDriveItem } from '../web/src/scraper/driveApi.js';

const attachment = (more = {}) => ({ id: 'a', filename: 'a.pdf', title: 'a.pdf', provider: 'link', status: 'link_only', source_url: 'https://files.example/a.pdf', downloaded_files: [], ...more });
const graphOf = (item = {}, attachments = [attachment()]) => ({
  courses: [{ id: 'c', name: 'מדעים 🎒', topics: [{ id: 't', title: 'Topic', materials: [{ id: 'c:material:1', title: 'Item', type: 'material', attachments, ...item }] }] }]
});

/** A .zip with packed files, as other programs write it. `also` lists more names for the same data. */
function packedZip(files) {
  const parts = [];
  const directory = [];
  let offset = 0;
  let count = 0;
  for (const { name, data, also = [], size = data.length } of files) {
    const packed = zlib.deflateRawSync(data, { level: 9 });
    const local = Buffer.alloc(30);
    [[0x04034b50, 0], [crc32(data), 14], [packed.length, 18], [size, 22]].forEach(([v, at]) => local.writeUInt32LE(v, at));
    [[8, 8], [Buffer.byteLength(name), 26]].forEach(([v, at]) => local.writeUInt16LE(v, at));
    parts.push(local, Buffer.from(name), packed);
    for (const other of [name, ...also]) {
      const central = Buffer.alloc(46);
      [[0x02014b50, 0], [crc32(data), 16], [packed.length, 20], [size, 24], [offset, 42]].forEach(([v, at]) => central.writeUInt32LE(v, at));
      [[8, 10], [Buffer.byteLength(other), 28]].forEach(([v, at]) => central.writeUInt16LE(v, at));
      directory.push(central, Buffer.from(other));
      count += 1;
    }
    offset += 30 + Buffer.byteLength(name) + packed.length;
  }
  const end = Buffer.alloc(22);
  [[0x06054b50, 0], [Buffer.concat(directory).length, 12], [offset, 16]].forEach(([v, at]) => end.writeUInt32LE(v, at));
  [[count, 8], [count, 10]].forEach(([v, at]) => end.writeUInt16LE(v, at));
  return new File([...parts, ...directory, end], 'x.zip');
}
const index = (graph) => ({ name: 'manifest.json', data: Buffer.from(JSON.stringify(graph)) });

let copies = 0;
/** The real app on a made-up page, opened at `hash`. */
async function visit(hash, use, change = () => {}) {
  const page = installPage();
  const realFetch = globalThis.fetch;
  const opened = [];
  globalThis.open = (url, ...rest) => { opened.push([url, ...rest]); };
  change(page);
  page.hash = hash; // The page opens at this address; nobody went there from another one.
  try {
    const { startApp } = await import(`../web/src/ui/app.js?security=${copies += 1}`);
    startApp(page.root);
    await use(page, opened);
  } finally {
    await page.pause(30);
    globalThis.fetch = realFetch;
    delete globalThis.open;
    delete globalThis.top;
    delete globalThis.self;
    page.restore();
  }
}
const linkTo = async (graph) => `#/view?data=${await encodeSharePayload(normalizeArchive(graph))}`;
/** As above, but nothing is taken out first: whoever writes a link by hand can put anything into it. */
const rawLink = (graph) => `#/view?data=z:${zlib.deflateRawSync(JSON.stringify(graph)).toString('base64url')}`;

test('only the app’s own scripts and Google’s sign-in may run on the page', () => {
  for (const file of ['index.html', '404.html']) {
    const html = fs.readFileSync(new URL(`../web/${file}`, import.meta.url), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    const policy = Object.fromEntries(/http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)[1].split(';').map((d) => d.trim().split(/\s+/)).map(([name, ...values]) => [name, values]));
    assert.deepEqual(policy['default-src'], ["'none'"]);
    assert.deepEqual(policy['script-src'].filter((s) => s !== 'https://accounts.google.com/gsi/'), ["'self'"]);
    assert.deepEqual([policy['base-uri'], policy['form-action']], [["'none'"], ["'none'"]]);
    assert.ok(!/unsafe/.test(html));
    assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<script'), 'the rule comes before every script');
    assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)|\son\w+=|\sstyle=/, 'nothing that the rule would block');
  }
});

test('the page does not run inside another website', async () => {
  const strange = { get location() { throw new Error('Blocked a frame from accessing a cross-origin frame.'); } };
  await visit('#/demo', async (page) => {
    assert.match(page.text(), /tab of its own/);
    assert.equal(page.button(/./), undefined);
  }, () => { globalThis.top = strange; globalThis.self = globalThis; });
});

test('a share link that was cut says so, and one with a stray mark still opens', async () => {
  const link = await encodeSharePayload(normalizeArchive(graphOf()));
  for (const bad of [link.slice(0, -30), link.slice(0, link.length / 2), 'z:', 'z:%%%', link.slice(2), '']) await assert.rejects(decodeSharePayload(bad), /not whole/, bad);
  for (const good of [link, `${link}.`, `${link})`, `${link}"`, `${link}>`, `${link.slice(0, 40)}\r\n ${link.slice(40)}`, link.replace(':', '%3A')]) {
    assert.equal((await decodeSharePayload(good)).graph.courses[0].name, 'מדעים 🎒');
  }
  await visit(`#%2Fview%3Fdata%3D${encodeURIComponent(link)}`, async (page) => { await page.until(() => /Item/.test(page.text())); });
  await visit(`#/view%3Fdata%3D${link}`, async (page) => { await page.until(() => /Item/.test(page.text())); });
  await visit('#%2Fview%3Fdata%3D%ff', async (page) => { await page.until(() => /Archive my Classroom/.test(page.text())); });
  await visit(`#/view?data=${link.slice(0, 60)}`, async (page) => { await page.until(() => /not whole/.test(page.body.textContent)); });
});

test('a small link or .zip cannot unpack to an enormous size', async () => {
  const huge = Buffer.alloc(300e6, 32);
  await assert.rejects(decodeSharePayload(`z:${zlib.deflateRawSync(huge.subarray(0, 40e6)).toString('base64url')}`), /enormous/);
  await assert.rejects(importFile(packedZip([index(graphOf()), { name: 'files/a', data: huge }])), /enormous/);
  await assert.rejects(importFile(packedZip([{ ...index(graphOf()), data: huge }])), /enormous/);
  const many = Array.from({ length: 40 }, (_, i) => `files/${i}`);
  await assert.rejects(importFile(packedZip([index(graphOf()), { name: 'files/x', data: huge.subarray(0, 10e6), also: many }])), /enormous/);
  const crowd = { courses: [{ topics: [{ materials: Array(30_000).fill({}) }] }] };
  await assert.rejects(decodeSharePayload(`z:${zlib.deflateRawSync(JSON.stringify(crowd)).toString('base64url')}`), /enormous/);
  // An ordinary archive that another program packed again still opens.
  const text = Buffer.from('The quick brown fox. '.repeat(20_000));
  assert.equal((await importFile(packedZip([index(graphOf()), { name: 'files/a.txt', data: text }]))).files.size, 1);
});

test('a .zip with very many entries opens in a moment', async () => {
  const wanted = Array.from({ length: 300 }, (_, i) => attachment({ id: `a${i}`, provider: 'drive', status: 'complete', local_path: `p${i}`, downloaded_files: [{ label: 'original', filename: 'f', local_path: `p${i}`, sha256: '0'.repeat(64), bytes: 1 }] }));
  const start = Date.now();
  const loaded = await importFile(packedZip([
    index(graphOf({}, wanted)),
    { name: 'files/same', data: Buffer.from('x'), also: Array(1000).fill('files/same') },
    { name: 'files/other', data: Buffer.from('y'), also: Array.from({ length: 1000 }, (_, i) => `other/${i}`) }
  ]));
  assert.equal(loaded.integrity.missing.length, 300);
  assert.ok(Date.now() - start < 8000, `${Date.now() - start} ms`);
});

test('links say where they really go', async () => {
  assert.equal(openLabel('https://classroom.google.com/c/abc'), 'Open in Classroom');
  for (const url of ['https://classroom.google.com.files.example/c/abc', 'https://classroom.google.com@example.com/', 'https://files.example/classroom.google.com']) {
    assert.match(openLabel(url), /^Open ((classroom\.google\.com\.)?files\.example|example\.com)$/);
  }
  assert.equal(openLabel('https://docs.google.com/x', 'google.com', 'Open it at Google'), 'Open it at Google');
  assert.equal(openLabel('https://notgoogle.com/x', 'google.com', 'Open it at Google'), 'Open notgoogle.com');
  for (const url of ['javascript:alert(1)', ' JavaScript:alert(1)', 'data:text/html,x', 'vbscript:x', 'file:///etc/passwd', 'blob:https://a/b', '//files.example', 'https://', null, {}, 7]) assert.equal(safeUrl(url), null, String(url));

  const graph = graphOf({ source_url: 'https://signin.example/classroom' }, [attachment({ source_url: 'https://files.example/x' }), attachment({ id: 'b', source_url: 'javascript:alert(1)', filename: 'bad' })]);
  await visit(rawLink(graph), async (page, opened) => {
    await page.until(() => /Item/.test(page.text()));
    assert.match(page.text(), /Open signin\.example/);
    assert.doesNotMatch(page.text(), /Open in Classroom/);
    assert.match(page.text(), /opens files\.example/);
    for (const link of page.root.all((e) => e.tag === 'a')) assert.match(link.getAttribute('href'), /^https?:/);
    for (const button of page.root.all((e) => e.classList.contains('attach'))) button.click();
    assert.deepEqual(opened, [['https://files.example/x', '_blank', 'noopener,noreferrer']]);
  });
});

test('an attachment names its site whatever the archive says about it', async () => {
  const away = 'https://signin.example/login';
  const list = [['folder', {}], ['partial', { reason: 'Saved as pdf' }], ['failed', {}], ['link_only', {}], ['complete', {}]].map(([status, more], i) => attachment({ id: `${i}`, filename: `f${i}`, status, source_url: away, ...more }));
  await visit(rawLink(graphOf({}, list)), async (page) => {
    await page.until(() => /f4/.test(page.text()));
    for (const button of page.root.all((e) => e.classList.contains('attach'))) assert.match(button.textContent, /opens signin\.example/);
  });
});

test('the app opens archives in browsers that lack newer functions', async () => {
  const { canParse } = URL;
  delete URL.canParse;
  try {
    await visit(await linkTo(graphOf()), async (page) => { await page.until(() => /Item/.test(page.text())); });
  } finally {
    URL.canParse = canParse;
  }
  for (const dir of ['', 'ui/', 'util/', 'archive/', 'scraper/']) {
    const folder = new URL(`../web/src/${dir}`, import.meta.url);
    for (const name of fs.readdirSync(folder).filter((n) => n.endsWith('.js'))) {
      assert.doesNotMatch(fs.readFileSync(new URL(name, folder), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/ .*/g, ''), /URL\.canParse|\(\?<[!=]/, `${name}: Safari learned this only lately`);
    }
  }
});

test('text in an archive stays text, whatever stands where', async () => {
  const code = '<img src=x onerror=alert(1)><script>alert(1)</script>';
  const odd = { toString: 1 };
  const graph = graphOf(
    { title: code, description: code, type: '__proto__', state: 'constructor', due_date: code, choices: [code, odd, null], max_points: code, rubric: { criteria: [{ title: code, levels: [{ title: code, points: code }] }] }, submissions: [{ state: 'toString', grade: code, answer: code }] },
    [attachment({ filename: code, provider: 'constructor', status: 'hasOwnProperty', reason: code, folder_path: code })]
  );
  Object.assign(graph.courses[0], { name: code, teacher: odd, section: code, description: code, room: code });
  await visit(rawLink(graph), async (page) => {
    await page.until(() => page.text().includes(code));
    assert.deepEqual(page.root.all((e) => ['script', 'img', 'iframe', 'object', 'embed', 'style', 'link', 'base', 'form'].includes(e.tag)), []);
    assert.doesNotMatch(page.text(), /native code|\[object/);
    for (const badge of page.root.all((e) => /type-/.test(e.className))) assert.match(badge.className, /^badge type-other$/);
  });
  assert.equal({}.polluted, undefined);
  normalizeArchive(JSON.parse('{"courses":[{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":1}},"topics":[]}]}'));
  assert.equal({}.polluted, undefined);
});

test('a file is shown as what it is, never as a page of this site', async () => {
  const kinds = {
    'page.html': ['text/html', 'text/plain'], 'page.png': ['text/html', 'image/png'], 'x.jpg': ['application/xhtml+xml', 'image/png'],
    'clip.mp4': ['text/html', 'video/mp4'], 'note.txt': ['text/xml', 'text/plain'], 'real.png': ['image/png', 'image/png'], 'paper.pdf': ['text/html', 'application/pdf']
  };
  const list = Object.entries(kinds).map(([name, [mime]]) => attachment({ id: name, filename: name, title: name, provider: 'drive', status: 'complete', mime_type: mime, local_path: name, downloaded_files: [{ label: 'original', filename: name, local_path: name }] }));
  const zip = await exportZip(makeArchive(graphOf({}, list)), new Map(Object.keys(kinds).map((name) => [name, { blob: new Blob(['<script>alert(1)</script>']) }])));
  await visit('#/', async (page) => {
    page.root.all((e) => e.tag === 'input' && e.getAttribute('type') === 'file')[0].fire('change', { target: { files: [new File([zip], 'a.zip')] } });
    await page.until(() => /page\.html/.test(page.text()));
    for (const [name, [, shown]] of Object.entries(kinds)) {
      page.saved.length = 0;
      page.root.all((e) => e.classList.contains('attach') && e.textContent.includes(name))[0].click();
      assert.ok(page.saved[0].type.startsWith(shown), `${name}: ${page.saved[0].type}`);
    }
  });
});

test('a name cannot hide what kind of file it is', async () => {
  const name = 'report\u202Efdp.exe';
  await visit(rawLink(graphOf({}, [attachment({ filename: name })])), async (page) => {
    await page.until(() => /report/.test(page.text()));
    assert.match(page.text(), /reportfdp\.exe/);
  });
});

test('paths stay inside the archive when it is saved again', async () => {
  const paths = ['../../evil.txt', '/etc/passwd', 'C:\\Windows\\x', 'a\nb  files/other', 'ok/../../up'];
  const list = paths.map((local_path, i) => attachment({ id: `p${i}`, provider: 'drive', status: 'complete', local_path, downloaded_files: [{ label: 'original', filename: 'f', local_path }] }));
  const loaded = await importFile(packedZip([index(graphOf({}, list)), ...paths.map((p) => ({ name: `files/${p}`, data: Buffer.from('x') }))]));
  const again = await importFile(new File([await exportZip(loaded.archive, new Map([...loaded.files].map(([p, blob]) => [p, { blob }])))], 'b.zip'));
  for (const path of again.files.keys()) {
    assert.doesNotMatch(path, /(^|\/)\.\.(\/|$)|[\\\n\r]/, path);
  }
});

test('an archive is read only from a safe address, and nothing about the reader goes along', async () => {
  const base = 'https://page.example/app/';
  for (const bad of ['http://files.example/a.zip', 'http://localhost:8080/a', 'javascript:alert(1)', 'data:application/json,{}', 'file:///etc/passwd', 'ftp://files.example/a']) assert.throws(() => archiveAddress(bad, base), /https:/, bad);
  assert.equal(archiveAddress('sample/a.json', base), 'https://page.example/app/sample/a.json');
  assert.equal(archiveAddress('https://name:word@example.com/a.zip', base), 'https://example.com/a.zip');
  assert.equal(archiveAddress('https://github.com/me/files/blob/main/my%20class/a.zip?raw=true', base), 'https://raw.githubusercontent.com/me/files/main/my%20class/a.zip');
  assert.equal(archiveAddress('https://www.dropbox.com/scl/fi/abc/a.zip?rlkey=k&dl=0', base), 'https://dl.dropboxusercontent.com/scl/fi/abc/a.zip?rlkey=k');

  const realFetch = globalThis.fetch;
  const asked = [];
  const answer = (body, type = 'application/json') => { globalThis.fetch = async (...call) => { asked.push(call); if (!body) throw new TypeError('Failed to fetch'); return new Response(body, { headers: { 'content-type': type } }); }; };
  try {
    answer(JSON.stringify(graphOf()));
    assert.equal((await importFromUrl('https://files.example/a.json', {}, base)).graph.courses.length, 1);
    await checkAddress('https://files.example/a.json', base);
    assert.deepEqual(asked.map(([, options]) => [options.credentials, options.referrerPolicy]), Array(2).fill(['omit', 'no-referrer']));
    answer('<!doctype html><p>Sign in</p>', 'text/html');
    await assert.rejects(importFromUrl('https://files.example/a', {}, base), /web page, not an archive/);
    await assert.rejects(checkAddress('https://files.example/a', base), /web page, not an archive/);
    answer('');
    await assert.rejects(importFromUrl('https://files.example/a', {}, base), /files\.example did not let this page read the file/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('an address with its own ? and & opens when it was put in by hand', async () => {
  const asked = [];
  await visit('#/view?src=https://files.example/get?id=1&key=2', async (page) => { await page.until(() => /Item/.test(page.text())); }, () => {
    globalThis.fetch = async (url) => { asked.push(String(url)); return new Response(JSON.stringify(graphOf())); };
  });
  assert.deepEqual(asked, ['https://files.example/get?id=1&key=2']);
});

test('the share window makes a link to an uploaded copy only after it opens', async () => {
  let works = false;
  await visit(await linkTo(graphOf()), async (page) => {
    await page.until(() => /Item/.test(page.text()));
    page.button(/^Share/).click();
    await page.until(() => page.button(/Make link/));
    const [mine, typed] = page.body.all((e) => e.tag === 'input');
    assert.equal((await decodeSharePayload(mine.value.split('data=')[1])).graph.courses[0].name, 'מדעים 🎒');
    typed.value = 'https://name:word@example.com/get?id=1&key=2';
    await page.button(/Make link/).click();
    assert.match(page.body.textContent, /did not let this page read the file/);
    works = true;
    await page.button(/Make link/).click();
    const link = page.body.all((e) => e.tag === 'input')[2].value;
    assert.equal(new URLSearchParams(link.split('?').slice(1).join('?')).get('src'), 'https://example.com/get?id=1&key=2');
  }, () => { globalThis.fetch = async () => { if (!works) throw new TypeError('Failed to fetch'); return new Response(JSON.stringify(graphOf())); }; });
});

test('what is shared holds only what is on the list', async () => {
  const secret = 'PRIVATE';
  const graph = graphOf(
    { raw: { x: secret }, submissions: [{ grade: secret }], future_field: secret, source_url: `https://classroom.google.com/c/abc?authuser=${secret}&x=1`, rubric: { sourceSpreadsheetId: secret, criteria: [{ id: secret, title: 'Clear', levels: [{ title: 'Good', points: 3, x: secret }] }] } },
    [
      attachment({ provider: 'drive', status: 'complete', local_path: 'a.pdf', raw: secret, detail: secret, resource_key: secret, note: secret, future_field: secret, downloaded_files: [{ label: 'original', filename: 'a.pdf', local_path: 'a.pdf', owner: secret }] }),
      attachment({ id: 'mine', filename: `[My Submission] ${secret}`, provider: 'drive', is_submission: true, local_path: 'mine.pdf', downloaded_files: [{ label: 'original', filename: secret, local_path: 'mine.pdf' }] })
    ]
  );
  Object.assign(graph, { future_field: secret });
  Object.assign(graph.courses[0], { raw: secret, future_field: secret, enrollmentCode: secret });
  Object.assign(graph.courses[0].topics[0], { raw: secret, future_field: secret });
  const archive = { ...makeArchive(graph, { account: secret }), future_field: secret };
  archive.meta.future_field = secret;
  archive.report = { lists: [{ list: 'Materials', course: 'c', course_id: 'c', state: 'partial', count: 1, reason: 'why', detail: secret }], in_archive: {} };
  for (const shared of [makeShareable(archive), makeShareable(archive, { keepFiles: true })]) {
    assert.doesNotMatch(JSON.stringify(shared), /PRIVATE/);
    assert.deepEqual(shared.graph.courses[0].topics[0].materials[0].rubric, { criteria: [{ title: 'Clear', levels: [{ title: 'Good', points: 3 }] }] });
  }
  const zip = await exportShareZip(archive, new Map([['a.pdf', { blob: new Blob(['a']) }], ['mine.pdf', { blob: new Blob([secret]) }]]));
  assert.doesNotMatch(Buffer.from(await zip.arrayBuffer()).toString('latin1'), /PRIVATE/);
});

test('what was given to some students only, and who opened a link, is not shared', async () => {
  const graph = graphOf({ source_url: 'https://docs.google.com/document/d/x/edit?usp=drivesdk&ouid=1234567&rtpof=true' }, [attachment({ source_url: 'https://docs.google.com/a?ouid=1234567&authuser=me' })]);
  graph.courses[0].topics[0].materials.push({ id: 'n', title: 'A personal note', type: 'announcement', attachments: [], raw: { assigneeMode: 'INDIVIDUAL_STUDENTS' } });
  const text = JSON.stringify(makeShareable(makeArchive(graph)));
  assert.doesNotMatch(text, /personal note|1234567|authuser/);
  assert.match(text, /usp=drivesdk&rtpof=true/);
});

test('sharing is careful when it is not known who an item was for', async () => {
  const note = (more) => ({ id: 'n', title: 'A personal note', type: 'announcement', attachments: [], ...more });
  const marked = normalizeAnnouncement('c', { id: 'n', text: 'A personal note', assigneeMode: 'INDIVIDUAL_STUDENTS' });
  const graph = graphOf({}, [attachment({ status: 'link_only', filename: 'https://docs.google.com/forms/u/0/?authuser=me&ouid=777' })]);
  graph.courses[0].topics.push({ id: 'extra', title: 'Extra help for somebody', materials: [note({ for_some: marked.for_some })] }, { id: 'empty', title: 'Nothing yet', materials: [] });
  const text = JSON.stringify(makeShareable(makeArchive(graph)));
  assert.doesNotMatch(text, /personal note|Extra help|authuser|777|hadItems/);
  assert.match(text, /Nothing yet/);
  assert.equal(hasUnknownAudience(makeArchive(graphOf())), true);
  assert.equal(hasUnknownAudience(makeArchive(graphOf({ for_some: false }))), false);
});

test('the app makes no link that it would not open', async () => {
  const graph = graphOf();
  graph.courses[0].topics[0].materials = Array.from({ length: 700 }, (_, i) => ({ id: `${i}`, title: 'Same', type: 'announcement', description: 'x'.repeat(6000), attachments: [] }));
  assert.equal((await buildInlineShareLink(makeArchive(graph), 'https://app.example/')).ok, false);
  assert.equal((await buildInlineShareLink(makeArchive(graphOf()), 'https://app.example/')).ok, true);
});

test('leaving the page stops the reading of an archive', async () => {
  const realFetch = globalThis.fetch;
  let stopped = false;
  globalThis.fetch = async () => new Response(new ReadableStream({ async pull(c) { await new Promise((r) => { setTimeout(r, 2); }); c.enqueue(new Uint8Array(1024)); }, cancel() { stopped = true; } }));
  try {
    await visit('#/view?src=https%3A%2F%2Ffiles.example%2Fa.zip', async (page) => {
      await new Promise((r) => { setTimeout(r, 30); });
      assert.equal(stopped, false);
      globalThis.location.hash = '#/';
      await page.until(() => stopped);
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Drive files are found behind every address Google gives for them', () => {
  const id = 'a1b2c3d4e5f6g7h8i9j0';
  for (const find of [extractDriveFileId, engineDriveFileId]) {
    for (const url of [`https://drive.usercontent.google.com/download?id=${id}&export=download`, `https://www.google.com/url?q=https://drive.google.com/file/d/${id}/view&sa=D`, `https://spreadsheets.google.com/a/b/d/${id}/edit`, `https://drive.google.com/open?id=${id}`]) assert.equal(find(url), id, url);
    for (const url of [`https://usercontent.google.com.example/d/${id}`, `https://www.google.com/url?q=https://files.example/d/${id}`, `https://www.google.com/search?q=https://drive.google.com/file/d/${id}`, null, 'x']) assert.equal(find(url), null);
  }
});

test('a link in a class cannot make the browser call on devices nearby', () => {
  for (const host of ['localhost', 'router', '127.0.0.1', '10.0.0.1', '192.168.1.1', '172.20.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '[::1]', 'printer.local', 'nas.lan', 'x.localhost', 'intranet.corp', 'localhost.']) assert.ok(isPrivateHost(host), host);
  for (const host of ['files.example', '8.8.8.8', '172.32.0.1', 'local.example', '100.128.0.1']) assert.ok(!isPrivateHost(host), host);
  assert.equal(new URL('http://0x7f.1/').hostname, '127.0.0.1', 'other spellings of an address arrive here in this one');
});

test('a linked site that never stops sending does not keep the archive from ending', async () => {
  const realFetch = globalThis.fetch;
  const usual = LINKED_FILE.bytes;
  LINKED_FILE.bytes = 5 * 1024 * 1024;
  const list = { courses: [{ id: 'c', name: 'C' }] };
  const work = { courseWorkMaterial: [{ id: 'm', title: 'M', materials: [{ link: { url: 'https://files.example/endless.pdf', title: 'endless' } }, { link: { url: 'file://files.example/share/a', title: 'share' } }] }] };
  globalThis.fetch = async (address) => {
    const url = new URL(address);
    if (url.hostname === 'files.example') return new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(1024 * 1024)); } }, { highWaterMark: 0 }), { headers: { 'content-type': 'application/pdf' } });
    return new Response(JSON.stringify(url.pathname === '/v1/courses' ? list : url.pathname.endsWith('/courseWorkMaterials') ? work : {}), { headers: { 'content-type': 'application/json' } });
  };
  try {
    const { entities, files } = await scrapeClassroom({ session: { getToken: async () => 't', userId: 'me' } });
    assert.deepEqual(entities.attachments.map((a) => [a.title, a.status]), [['endless', 'partial'], ['share', 'link_only']]);
    assert.equal([...files.values()].length, 1, 'the address of the first is kept; the other is no web address');
  } finally {
    LINKED_FILE.bytes = usual;
    globalThis.fetch = realFetch;
  }
});

test('a very long name is cleaned in a moment', () => {
  const start = Date.now();
  assert.match(safeFilename(`${'.'.repeat(300_000)}x.pdf`), /\.pdf$/);
  assert.ok(Date.now() - start < 500);
});

test('the sign-in goes to Google only, and only encrypted', async () => {
  const session = { getToken: () => { throw new Error('asked for the sign-in'); } };
  for (const url of ['http://www.googleapis.com/x', 'https://googleapis.com.files.example/x', 'https://www.googleapis.com@example.com/x', 'https://files.example/x']) {
    await assert.rejects(googleFetch(session, url), /non-Google/, url);
  }
});

test('a copy from an earlier archive is used only if Google’s checksum is the same', async () => {
  const sum = (text) => import('node:crypto').then(({ createHash }) => createHash('sha256').update(text).digest('hex'));
  const real = await sum('real');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => (new URL(url).searchParams.get('alt') ? new Response('real')
    : new Response(JSON.stringify({ id: 'f', name: 'a.txt', mimeType: 'text/plain', size: '4', sha256Checksum: real, modifiedTime: 'day-1' })));
  try {
    const known = async (text) => ({ state: 'saved', modified_at: 'day-1', files: [{ label: 'original', name: 'a.txt', blob: new Blob([text]), bytes: 4, sha256: await sum(text) }] });
    const session = { getToken: async () => 'token' };
    const swapped = await fetchDriveItem(session, { fileId: 'f', known: await known('fake') });
    assert.equal(await swapped.files[0].blob.text(), 'real');
    const more = await known('real');
    more.files.push({ label: 'extra', name: 'extra.exe', blob: new Blob(['extra']), bytes: 5, sha256: await sum('extra') });
    assert.equal((await fetchDriveItem(session, { fileId: 'f', known: more })).files.length, 1);
    const same = await known('real');
    assert.equal((await fetchDriveItem(session, { fileId: 'f', known: same })).files[0], same.files[0]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
