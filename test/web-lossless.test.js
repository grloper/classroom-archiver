/**
 * The promise of the web app, tested against a made-up Google (see
 * testing/fake-classroom.js): nothing goes missing without being named, the
 * same classroom always gives the same archive, and what was exported comes
 * back identical.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import { createHash } from 'node:crypto';

import { install, world, ME } from '../testing/fake-classroom.js';
import { scrapeClassroom, cacheFromArchive } from '../web/src/scraper/scrapeEngine.js';
import { googleFetch } from '../web/src/scraper/googleFetch.js';
import { extractDriveFileId as webDriveId, extractAttachments as webAttachments, normalizeCourseWork } from '../web/src/scraper/normalize.js';
import * as engineParser from '../src/parsers/classroom.js';
import { GoogleSession } from '../web/src/scraper/googleAuth.js';
import { explain } from '../web/src/scraper/reasons.js';
import { assembleArchive, buildGraph, makeShareable, encodeSharePayload, decodeSharePayload } from '../web/src/archive/format.js';
import { eachAttachment, summarize, reportText, retryableCount } from '../web/src/archive/report.js';
import { exportZip } from '../web/src/archive/exporter.js';
import { importFile } from '../web/src/archive/importer.js';
import { readZip, writeZip } from '../web/src/util/zip.js';
import { crc32, Sha256, fingerprint } from '../web/src/util/checksum.js';
import { safeSegment, safeFilename, extname, uniquePath, pathKey } from '../web/src/util/paths.js';

const WHEN = '2026-12-30T10:00:00.000Z';

function fakeSession(google) {
  const session = {
    accessToken: 'token-1',
    renewals: 0,
    waits: [],
    sleep: async (ms) => { session.waits.push(ms); },
    getToken: async () => {
      if (!session.accessToken) { session.renewals += 1; session.accessToken = google.validToken; }
      return session.accessToken;
    }
  };
  return session;
}

async function run(options = {}, scrape = {}) {
  const google = install(options);
  const session = fakeSession(google);
  const warnings = [];
  try {
    const result = await scrapeClassroom({ session, onProgress: (p) => p.phase === 'warn' && warnings.push(p.message), ...scrape });
    const archive = assembleArchive(result, { generatedAt: WHEN, app: 'Test', source: 'web-scrape' });
    return { ...result, archive, session, warnings, log: google.log };
  } finally {
    google.restore();
  }
}

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());
const blobs = (files) => new Map([...files].map(([path, f]) => [path, { blob: f.blob }]));
function attachments(archive) {
  const all = [];
  eachAttachment(archive.graph, (a, where) => all.push({ ...a, where }));
  return all;
}
const inItem = (archive, title) => attachments(archive).filter((a) => a.where.item.title === title);

let first;
let zip;
before(async () => {
  first = await run({ jitter: 1 });
  zip = await exportZip(first.archive, blobs(first.files));
});
after(() => first.files.clear());

test('every item Google returned is in the archive, counted independently', () => {
  const w = world();
  const reachable = w.courses.map((c) => ({
    ...c,
    topic: c.fail?.topic ? [] : c.topic,
    announcements: c.fail?.announcements ? [] : c.announcements,
    courseWork: c.fail?.courseWork === 'page-3' ? c.courseWork.slice(0, 40) : c.courseWork
  }));
  const items = reachable.flatMap((c) => [...c.courseWork, ...c.courseWorkMaterial, ...c.announcements]);
  const handedIn = reachable.flatMap((c) => c.studentSubmissions).flatMap((s) => s.assignmentSubmission?.attachments || []);
  const expected = {
    courses: w.courses.length,
    topics: reachable.flatMap((c) => c.topic).length,
    items: items.length,
    attachments: items.flatMap((i) => i.materials || []).length + handedIn.length
  };
  assert.deepEqual(first.archive.report.in_archive, expected);
  assert.deepEqual(first.archive.report.from_google, expected);
  assert.equal(first.archive.report.counts_match, true);
});

test('every word survives: titles, descriptions, answers, grades and Google’s raw text', () => {
  const kept = JSON.stringify(first.archive);
  for (const course of world().courses) {
    for (const item of [...course.courseWork.slice(0, 40), ...course.courseWorkMaterial, ...(course.fail?.announcements ? [] : course.announcements)]) {
      assert.ok(kept.includes(JSON.stringify(item)), `raw ${item.id}`);
    }
    for (const sub of course.studentSubmissions) assert.ok(kept.includes(JSON.stringify(sub)), `submission ${sub.id}`);
  }
  const bio = first.archive.graph.courses.find((c) => c.id === '1');
  const all = bio.topics.flatMap((t) => t.materials);
  assert.equal(all.find((m) => m.title === 'שאלה פתוחה').submissions[0].answer, 'המיטוכונדריה מייצרת אנרגיה');
  assert.equal(all.find((m) => m.title === 'שאלה סגורה').submissions[0].answer, 'מיוזה');
  assert.deepEqual(all.find((m) => m.title === 'שאלה סגורה').choices, ['מיטוזה', 'מיוזה']);
  const main = all.find((m) => m.title === 'כל סוגי הקבצים');
  assert.equal(main.submissions[0].grade, 92);
  assert.equal(main.submissions[0].late, true);
  assert.equal(main.due_date, '2026-02-03T21:59:00Z');
  assert.ok(all.find((m) => m.title === 'My work on an assignment that is no longer available'));
});

test('a list that failed is reported as failed, never as empty', () => {
  const bad = first.archive.report.lists.filter((l) => l.state === 'failed' || l.state === 'partial');
  assert.deepEqual(bad.map((l) => [l.list, l.course, l.state, l.count]), [
    ['Topics', 'היסטוריה', 'failed', 0],
    ['Announcements', 'היסטוריה', 'failed', 0],
    ['Assignments and questions', 'אנגלית', 'partial', 40]
  ]);
  assert.ok(bad.every((l) => l.reason && l.help));
  assert.equal(first.archive.report.complete, false);
  assert.match(reportText(first.archive), /Assignments and questions in “אנגלית”: only 40 were read/);
});

test('items keep their place when their topic could not be read', () => {
  const history = first.archive.graph.courses.find((c) => c.name === 'היסטוריה');
  assert.deepEqual(history.topics.map((t) => [t.title, t.materials.map((m) => m.title)]), [['Topic name not available', ['מאמר', 'מפה']]]);
});

test('every attachment ends in exactly one state, and every gap has a reason and advice', () => {
  const { totals, problems } = summarize(first.archive.graph);
  assert.equal(Object.values(totals).reduce((a, b) => a + b), attachments(first.archive).length);
  assert.equal(totals.pending, 0);
  for (const p of problems) assert.ok(p.reason && p.help, p.name);
  const trouble = Object.fromEntries(inItem(first.archive, 'קבצים בעייתיים').map((a) => [a.file_id.split('-')[1], a.status === 'complete' ? 'complete' : `${a.status}:${a.code}`]));
  assert.deepEqual(trouble, {
    flaky500: 'complete', limited: 'complete', limited429: 'complete', offline: 'complete', corrupt: 'complete',
    forbidden: 'failed:no_access', deleted: 'failed:no_access', nodownload: 'failed:download_off', nodownloadDoc: 'failed:download_off',
    virus: 'failed:abusive', popular: 'failed:download_quota', alwaysCorrupt: 'failed:damaged',
    hugeDoc: 'partial:too_big_to_export', halfDoc: 'partial:too_big_to_export', shortcutBlocked: 'failed:no_access'
  });
});

test('links are honest: only a real file counts as saved', () => {
  const by = Object.fromEntries(inItem(first.archive, 'כל סוגי הקבצים').map((a) => [a.title, a]));
  assert.equal(by['סילבוס'].status, 'complete');
  for (const title of ['כתבה', 'אתר שאינו דרייב', 'שיעור מצולם', 'שאלון', 'עוזר לביולוגיה', 'מחברת מקורות', 'משהו מהעתיד', 'הסרטון שלי']) {
    assert.equal(by[title].status, 'link_only', title);
    assert.equal(by[title].local_path, null, title);
    assert.match(by[title].source_url, /^https:/, title);
  }
});

test('Google documents keep an editable copy, folders and shortcuts are followed', () => {
  const list = inItem(first.archive, 'כל סוגי הקבצים');
  const copies = (key) => list.find((a) => a.file_id?.startsWith(`file-${key}-`)).downloaded_files.map((f) => f.filename);
  assert.deepEqual(copies('gdoc'), ['שיעור 1.5 סיכום.pdf', 'שיעור 1.5 סיכום.docx']);
  assert.deepEqual(copies('slides').map(extname), ['.pdf', '.pptx']);
  assert.deepEqual(copies('sheet').map(extname), ['.xlsx']);
  assert.deepEqual(copies('vid').map(extname), ['.mp4']);
  assert.deepEqual(copies('shortcut'), ['דף עבודה.pdf']);
  assert.deepEqual(copies('keyed'), ['קובץ ישן.pdf']);
  const folder = list.find((a) => a.title === 'תיקיית השיעור');
  assert.equal(list.filter((a) => a.parent_id === folder.id).length, 6);
  assert.equal(list.filter((a) => a.parent_id?.startsWith(`${folder.id}/`)).length, 3);
});

test('the downloaded bytes are the uploaded bytes, also after drops and corruption', async () => {
  const { files } = world();
  let checked = 0;
  for (const a of attachments(first.archive)) {
    const source = files[a.file_id?.split('-')[1]];
    if (a.status !== 'complete' || !source?.bytes) continue;
    assert.equal(sha(await bytesOf(first.files.get(a.local_path).blob)), sha(source.bytes), a.local_path);
    checked += 1;
  }
  assert.ok(checked > 50, String(checked));
  assert.ok(first.log.some((l) => l.includes('file-big')));
});

test('same classroom, same archive: names, order and bytes do not depend on download order or an expired sign-in', async () => {
  const mine = (await fingerprint(zip)).sha256;
  for (const options of [{ jitter: 7, expireAfter: 90 }, { jitter: 0 }]) {
    const other = await run(options);
    assert.equal(other.session.renewals, options.expireAfter ? 1 : 0);
    assert.equal((await fingerprint(await exportZip(other.archive, blobs(other.files)))).sha256, mine);
  }
});

test('order: Google’s topics, then newest first with ties settled by id', () => {
  const bio = first.archive.graph.courses.find((c) => c.id === '1');
  assert.deepEqual(bio.topics.map((t) => t.title), ['תאים', 'גנטיקה', 'תאים', 'נושא ריק', 'Uncategorized']);
  for (const topic of bio.topics) {
    const keys = topic.materials.map((m) => [-(Date.parse(m.created_at) || 0), m.id]);
    assert.deepEqual(keys, [...keys].sort((x, y) => x[0] - y[0] || (x[1] < y[1] ? -1 : 1)));
  }
  const listed = world().courses[0].courseWork.find((w) => w.id === 'w-all').materials.map((m) => Object.values(m)[0]);
  const top = inItem(first.archive, 'כל סוגי הקבצים').filter((a) => !a.parent_id && !a.is_submission);
  assert.deepEqual(top.map((a) => a.title), listed.map((m) => (m.driveFile || m).title));
});

test('file names are safe and unique on every system', () => {
  const paths = [...first.files.keys()];
  assert.equal(new Set(paths.map(pathKey)).size, paths.length);
  for (const path of paths) {
    assert.ok(path.length <= 190, `${path.length} ${path}`);
    for (const part of path.split('/')) {
      assert.ok(part && part.isWellFormed(), path);
      assert.doesNotMatch(part, /[<>:"\\|?*\u0000-\u001f\u202a-\u202e]|[. ]$/, path);
      assert.doesNotMatch(part, /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i, path);
    }
  }
  // Two courses, topics or items with one name never share a folder.
  const folders = new Map();
  for (const a of attachments(first.archive)) {
    if (!a.local_path) continue;
    const dir = a.local_path.split('/').slice(0, 4).join('/');
    assert.equal(folders.get(dir) ?? a.where.item.id, a.where.item.id);
    folders.set(dir, a.where.item.id);
  }
});

test('export → import returns identical data, and a second export the identical .zip', async () => {
  const loaded = await importFile(new File([zip], 'renamed.bin'));
  assert.deepEqual(loaded.archive, JSON.parse(JSON.stringify(first.archive)));
  assert.equal(loaded.integrity.complete, true);
  assert.equal(loaded.integrity.ok, first.files.size);
  assert.equal(loaded.integrity.unchecked, 0);
  assert.deepEqual([...loaded.files.keys()].sort(), [...first.files.keys()].sort());
  for (const [path, file] of first.files) assert.equal((await fingerprint(loaded.fileBlob(path))).sha256, (await fingerprint(file.blob)).sha256);
  const again = await exportZip(loaded.archive, new Map([...loaded.files].map(([p, blob]) => [p, { blob }])));
  assert.equal((await fingerprint(again)).sha256, (await fingerprint(zip)).sha256);
});

test('import names exactly what is missing or damaged', async () => {
  const { entries } = await readZip(zip);
  const victims = entries.filter((e) => e.name.startsWith('files/') && e.size > 100);
  const rebuilt = [];
  for (const e of entries) {
    if (e === victims[0]) continue;
    let blob = await e.blob();
    if (e === victims[1]) { const b = await bytesOf(blob); b[50] ^= 1; blob = new Blob([b]); }
    rebuilt.push({ name: e.name, blob, crc32: crc32(await bytesOf(blob)) });
  }
  const loaded = await importFile(new File([writeZip(rebuilt)], 'x.zip'));
  assert.deepEqual(loaded.integrity.missing.map((m) => `files/${m.path}`), [victims[0].name]);
  assert.deepEqual(loaded.integrity.damaged.map((m) => `files/${m.path}`), [victims[1].name]);
  assert.equal(loaded.integrity.complete, false);
  const seen = [];
  await exportZip(loaded.archive, new Map([...loaded.files].map(([p, blob]) => [p, { blob }])), { onProblems: (p) => seen.push(p) });
  assert.deepEqual([seen[0].missing.length, seen[0].damaged.length], [1, 1]);
});

test('a .zip that was cut short still opens and lists what is gone', async () => {
  const loaded = await importFile(new File([zip.slice(0, Math.floor(zip.size * 0.6))], 'cut.zip'));
  assert.equal(loaded.integrity.truncated, true);
  assert.ok(loaded.integrity.missing.length + loaded.integrity.damaged.length > 0);
  assert.equal(loaded.integrity.ok + loaded.integrity.missing.length + loaded.integrity.damaged.length, first.files.size);
  assert.deepEqual(loaded.archive, JSON.parse(JSON.stringify(first.archive)));
  await assert.rejects(importFile(new File([zip.slice(0, 500)], 'stub.zip')), /index is damaged|missing manifest/);
  await assert.rejects(importFile(new File([], 'empty.zip')), /empty/);
});

test('a .zip re-packed inside a folder, on a Mac or with garbled names still opens whole', async () => {
  const { entries } = await readZip(zip);
  const repack = async (rename) => {
    const list = [];
    for (const e of entries) list.push({ name: rename(e.name), blob: await e.blob(), crc32: e.crc32 });
    list.push({ name: '__MACOSX/manifest.json', blob: new Blob(['junk']), crc32: crc32(new TextEncoder().encode('junk')) });
    return importFile(new File([writeZip(list)], 'x.zip'));
  };
  for (const rename of [
    (n) => `my-files/גיבוי files/${n}`,
    (n) => n.normalize('NFD'),
    (n) => (n.startsWith('files/') ? n.replace(/[^\x20-\x7e]/g, '?') : n)
  ]) {
    const loaded = await repack(rename);
    assert.deepEqual([loaded.integrity.complete, loaded.integrity.ok], [true, first.files.size]);
  }
});

test('archives from the previous version and from the local engine still open', async () => {
  const file = new Blob(['old bytes']);
  const attachment = { id: 'a', filename: 'f.pdf', local_path: 'courses/מתמטיקה/T/M/f.pdf', status: 'complete', provider: 'drive', bytes: 9, downloaded_files: [] };
  const graph = { generated_at: WHEN, courses: [{ id: 'c', name: 'מתמטיקה', topics: [{ id: 't', title: 'T', materials: [{ id: 'm', title: 'M', attachments: [attachment] }] }] }] };
  const crc = crc32(await bytesOf(file));
  const pack = (index, body, prefix) => {
    const blob = new Blob([JSON.stringify(body)]);
    return bytesOf(blob).then((b) => new File([writeZip([{ name: index, blob, crc32: crc32(b) }, { name: prefix + attachment.local_path, blob: file, crc32: crc }])], 'old.zip'));
  };
  for (const old of [
    await pack('manifest.json', { format: 'classroom-archive', version: 1, meta: {}, graph }, 'files/'),
    await pack('output/master_index.json', graph, 'output/')
  ]) {
    const loaded = await importFile(old);
    assert.equal(await loaded.fileBlob(attachment.local_path).text(), 'old bytes');
    assert.deepEqual([loaded.integrity.complete, loaded.integrity.unchecked], [true, 1]);
  }
  await assert.rejects(importFile(new File([JSON.stringify({ format: 'classroom-archive', version: 99, graph })], 'x.json')), /newer version/);
});

test('trying again repeats only what failed, and ends like a clean run', async () => {
  const google = install({ jitter: 3 });
  const session = fakeSession(google);
  const one = await scrapeClassroom({ session });
  const before = google.log.length;
  const a = assembleArchive(one, { generatedAt: WHEN });
  assert.ok(retryableCount(a.graph, a.report) > 0);
  google.healed = true; // The servers recovered and the owner shared the files.
  const two = await scrapeClassroom({ session, cache: one.cache });
  google.restore();
  const again = google.log.slice(before);
  assert.ok(!again.some((l) => l.includes('file-worksheet')), 'a saved file is not downloaded twice');
  const b = assembleArchive(two, { generatedAt: WHEN });
  assert.equal(b.report.lists.filter((l) => l.state === 'failed' || l.state === 'partial').length, 0);
  assert.equal(b.graph.courses.find((c) => c.name === 'אנגלית').topics[0].materials.length, 45);
  const clean = await run({ healed: true });
  assert.deepEqual(b, clean.archive.meta ? { ...clean.archive, meta: b.meta } : null);
});

test('stopping keeps what was read, and continuing finishes the job', async () => {
  const google = install({ jitter: 2 });
  const session = fakeSession(google);
  const stop = new AbortController();
  const { createCache } = await import('../web/src/scraper/scrapeEngine.js');
  const cache = createCache();
  let files = 0;
  await assert.rejects(scrapeClassroom({
    session, cache, signal: stop.signal,
    onProgress: (p) => { if (p.phase === 'download' && (files += 1) === 25) stop.abort(); }
  }), { name: 'AbortError' });
  const saved = cache.items.size;
  assert.ok(saved > 10);
  const result = await scrapeClassroom({ session, cache });
  google.restore();
  assert.deepEqual(assembleArchive(result, { generatedAt: WHEN, app: 'Test', source: 'web-scrape' }), first.archive);
});

test('an opened archive can be continued without downloading its files again', async () => {
  const loaded = await importFile(new File([zip], 'a.zip'));
  const cache = await cacheFromArchive(loaded);
  const next = await run({ healed: true }, { cache });
  assert.ok(!next.log.some((l) => /file-(big|worksheet).*alt=media/.test(l)));
  assert.ok(next.log.some((l) => /file-forbidden.*alt=media/.test(l)));
  const clean = await run({ healed: true });
  assert.deepEqual(next.archive, clean.archive);
});

test('a teacher gets drafts, and students’ work is left out openly', () => {
  const club = first.archive.graph.courses.find((c) => c.name === 'חוג תכנות');
  assert.deepEqual(club.topics[0].materials.map((m) => [m.title, m.state]), [['טיוטה', 'DRAFT'], ['פורסם', undefined]]);
  const subs = first.archive.report.lists.find((l) => l.course === 'חוג תכנות' && l.list === 'Submissions');
  assert.equal(subs.state, 'not_asked');
  assert.ok(subs.reason);
});

test('switching downloads off is recorded, not hidden', async () => {
  const { archive, files } = await run({}, { includeDrive: false, courseFilterIds: ['2', 'gone'] });
  assert.equal(files.size, 0);
  assert.equal(summarize(archive.graph).totals.not_asked, 1);
  assert.equal(archive.report.complete, false);
  assert.ok(archive.report.lists.some((l) => l.list === 'Course' && l.course === 'gone' && l.state === 'failed'));
});

test('parallel requests share one renewal when the sign-in expires', async () => {
  let asked = 0;
  const session = new GoogleSession('client', ['a', 'b']);
  session.tokenClient = { requestAccessToken: () => { asked += 1; setTimeout(() => session.settle({ access_token: `t${asked}`, expires_in: 3600, scope: 'a' }), 5); } };
  const tokens = await Promise.all([1, 2, 3, 4].map(() => session.getToken()));
  assert.deepEqual(tokens, ['t1', 't1', 't1', 't1']);
  assert.deepEqual(session.missingScopes, ['b']);
  // Popups blocked: wait for a click instead of hanging or failing the files.
  session.dropToken('t1');
  let clicks = 0;
  session.tokenClient = { requestAccessToken: () => setTimeout(() => session.settle(clicks ? { access_token: 't2', expires_in: 3600 } : { error: 'popup_failed_to_open' }), 1) };
  session.onNeedClick = async (ask) => { clicks += 1; await ask(); };
  assert.deepEqual(await Promise.all([session.getToken(), session.getToken()]), ['t2', 't2']);
  assert.equal(clicks, 1);
});

test('requests: waits grow, a quiet connection is cut, the token goes only to Google', async () => {
  const real = globalThis.fetch;
  try {
    const session = { waits: [], getToken: async () => 't', sleep: async (ms) => { session.waits.push(ms); } };
    let calls = 0;
    globalThis.fetch = async () => { calls += 1; return new Response('{}', { status: calls < 4 ? 503 : 200 }); };
    await googleFetch(session, 'https://www.googleapis.com/x');
    assert.ok(session.waits[0] >= 1000 && session.waits[1] >= 2000 && session.waits[2] >= 4000);
    globalThis.fetch = (url, { signal }) => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))); });
    await assert.rejects(googleFetch(session, 'https://www.googleapis.com/x', { stallMs: 10, retries: 1 }), (err) => explain(err).code === 'network');
    await assert.rejects(googleFetch(session, 'https://evil.example/www.googleapis.com'), /non-Google/);
  } finally {
    globalThis.fetch = real;
  }
});

for (const [tool, extractAttachments, extractDriveFileId] of [
  ['web app', webAttachments, webDriveId],
  ['local engine', engineParser.extractAttachments, engineParser.extractDriveFileId]
]) test(`attachments in the ${tool}: every known shape, and unknown ones are kept`, () => {
  const kinds = extractAttachments([
    { driveFile: { driveFile: { id: 'd' } } }, { youtubeVideo: { id: 'y' } }, { youTubeVideo: { id: 'y' } }, { link: { url: 'https://a.example' } },
    { form: { formUrl: 'https://f' } }, { gem: { id: 'g' } }, { notebook: { id: 'n' } }, { future: { title: 'x' } }, {}
  ], 'm').map((a) => a.provider);
  assert.deepEqual(kinds, ['drive', 'youtube', 'youtube', 'link', 'form', 'gem', 'notebook', 'unknown', 'unknown']);
  assert.equal(extractDriveFileId('https://site.example/d/abcdefghijklmnopqrstu'), null);
  assert.equal(extractDriveFileId('https://site.example/?id=abcdefghijklmnopqrstu'), null);
  assert.equal(extractDriveFileId('https://docs.google.com/document/d/abcdefghijklmnopqrstu/edit'), 'abcdefghijklmnopqrstu');
  assert.equal(extractDriveFileId('https://drive.google.com/drive/folders/abcdefghijklmnopqrstu?x=1'), 'abcdefghijklmnopqrstu');
  assert.equal(extractDriveFileId('https://drive.google.com/open?id=abcdefghijklmnopqrstu'), 'abcdefghijklmnopqrstu');
  assert.equal(extractDriveFileId('https://docs.google.com/forms/d/e/1FAIpQLSabcdefghijklm/viewform'), null);
});

test('share links leave out grades, answers and the account', async () => {
  const shared = makeShareable({ ...first.archive, meta: { ...first.archive.meta, account: 'someone' } });
  const text = JSON.stringify(await decodeSharePayload(await encodeSharePayload(shared)));
  for (const secret of ['מייצרת אנרגיה', '"grade"', 'assignedGrade', 'someone', ME, '"raw"']) assert.ok(!text.includes(secret), secret);
});

test('buildGraph never drops an item, whatever its topic says', () => {
  const material = normalizeCourseWork('c', { id: 'w', title: 'W', topicId: 'nowhere' });
  const graph = buildGraph({ courses: [{ id: 'c', name: 'C' }], topics: [], materials: [material], attachments: [] }, WHEN);
  assert.equal(graph.courses[0].topics[0].materials[0].title, 'W');
});

test('names: extensions survive cutting, emoji stay whole', () => {
  assert.equal(extname('שיעור 1.5 סיכום'), '');
  assert.equal(extname('a.tar.gz'), '.gz');
  assert.equal(safeFilename(`${'א'.repeat(300)}.docx`, 'file', 50).length, 50);
  assert.ok(safeFilename(`${'א'.repeat(300)}.docx`, 'file', 50).endsWith('.docx'));
  assert.ok(safeSegment('🧬'.repeat(100), 'x', 33).isWellFormed());
  assert.equal(safeSegment('café שָׁלוֹם'), 'café שָׁלוֹם'.normalize('NFC'));
  assert.equal(safeSegment('nul.txt'), 'nul_.txt');
  assert.equal(safeSegment('...'), 'untitled');
  const used = new Set();
  assert.deepEqual(['A.pdf', 'a.pdf', 'A.PDF'].map((p) => uniquePath(p, used)), ['A.pdf', 'a (2).pdf', 'A (3).PDF']);
});

test('checksums agree with Node’s own', async () => {
  for (const size of [0, 1, 55, 56, 64, 1000, 200_001]) {
    const bytes = new Uint8Array(size).map((_, i) => (i * 31 + size) & 255);
    const sum = new Sha256();
    for (let i = 0; i < size; i += 4099) sum.update(bytes.subarray(i, i + 4099));
    assert.equal(sum.hex(), sha(bytes));
    assert.equal((await fingerprint(new Blob([bytes]))).sha256, sha(bytes));
  }
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});
