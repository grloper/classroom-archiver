/**
 * The promise of the web app, tested against a made-up Google (see
 * testing/fake-classroom.js): nothing goes missing without being named, the
 * same classroom always gives the same archive, and what was exported comes
 * back identical.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import { ReadableStream } from 'node:stream/web';
import { createHash } from 'node:crypto';

import { install, world, answer, rubric, ME } from '../testing/fake-classroom.js';
import { scrapeClassroom, cacheFromArchive } from '../web/src/scraper/scrapeEngine.js';
import { getFileMetadata, joinTries, withExtension } from '../web/src/scraper/driveApi.js';
import { googleFetch } from '../web/src/scraper/googleFetch.js';
import { extractDriveFileId as webDriveId, driveLinksInText as webLinksInText, extractAttachments as webAttachments, normalizeCourseWork } from '../web/src/scraper/normalize.js';
import * as engineParser from '../src/parsers/classroom.js';
import { GoogleSession, parseClassroomUrl } from '../web/src/scraper/googleAuth.js';
import { explain } from '../web/src/scraper/reasons.js';
import { assembleArchive, buildGraph, hasUnmarkedWork, makeShareable, encodeSharePayload, decodeSharePayload } from '../web/src/archive/format.js';
import { eachAttachment, summarize, reportText, retryableCount } from '../web/src/archive/report.js';
import { exportZip, exportShareZip, exportJson } from '../web/src/archive/exporter.js';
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

test('files at Google are saved also when a class only links to them', async () => {
  const list = inItem(first.archive, 'קבצים מאחורי קישורים');
  assert.deepEqual(list.map((a) => [a.filename, a.status, Boolean(a.from_text)]), [
    ['הורדה.pdf', 'complete', false], ['מתוך מסמך.pdf', 'complete', false],
    ['מסמך שכתוב בהודעה.pdf', 'complete', true], ['קובץ שכתוב בהודעה.pdf', 'complete', true],
    ['Drive file linked in the text', 'failed', true]
  ]);
  for (const a of list.slice(0, 4)) {
    const bytes = await bytesOf(first.files.get(a.local_path).blob);
    assert.ok(bytes.length > 20 && sha(bytes) === a.sha256, a.filename);
  }
  assert.match(list[4].reason, /not shared with this account/);
  assert.equal(first.archive.report.files_from_text, 3);
  const shared = makeShareable(first.archive, { keepFiles: true }).graph.courses.flatMap((c) => c.topics.flatMap((t) => t.materials)).find((m) => m.title === 'קבצים מאחורי קישורים');
  assert.deepEqual(shared.attachments.map((a) => a.filename), ['הורדה.pdf', 'מתוך מסמך.pdf'], 'the class was not given the others');
});

test('addresses in a text are read as a person would read them', () => {
  const id = 'a1b2c3d4e5f6g7h8i9j0';
  for (const find of [webLinksInText, engineParser.driveLinksInText]) {
    const ids = (text, have) => find(text, have).map((l) => l.fileId);
    for (const text of [`https://docs.google.com/document/d/${id}/edit.`, `ראו (drive.google.com/open?id=${id})`, `ב־https://drive.google.com/file/d/${id}/view?usp=sharing, ותודה`,
      `<https://docs.google.com/spreadsheets/d/${id}/edit#gid=0>`, `https://drive.google.com/drive/folders/${id}!`, `HTTPS://DOCS.google.com/presentation/d/${id}`]) assert.deepEqual(ids(text), [id], text);
    assert.deepEqual(ids(`https://docs.google.com/document/d/${id}/edit https://docs.google.com/document/d/${id}/view`), [id], 'one file, one copy');
    assert.deepEqual(ids(`https://docs.google.com/document/d/${id}/edit`, [id]), [], 'attached anyway');
    for (const text of ['', null, 'docs.google.com', `https://files.example/docs.google.com/document/d/${id}`, `https://docs.google.com.example/d/${id}`]) assert.deepEqual(ids(text), [], String(text));
    // Written close together, or with something right behind them.
    const other = 'z9y8x7w6v5u4t3s2r1q0';
    for (const between of [';', ')(', '*', '—', ',', '']) assert.deepEqual(ids(`https://drive.google.com/file/d/${id}/view${between}https://docs.google.com/document/d/${other}/edit`), [id, other], between);
    for (const text of [`[https://example.com](https://drive.google.com/file/d/${id}/view)`, `https://short.example/x,https://drive.google.com/file/d/${id}/view`, `https://drive.google.com/file/d/${id}'s`, `https://drive.google.com/file/d/${id}(עמוד3)`,
      `https://drive.google.com/file/d/${id},file2`, `https://drive.google.com/open?id=${id},thanks`, `https://drive.google.com/open?usp=x&amp;id=${id}`, `https://drive.google.com/file/d/${id}\u200f/view`]) assert.deepEqual(ids(text), [id], text);
    assert.deepEqual(ids(`https://docs.google.com/forms/d/${id}/viewform`), [], 'a form is not a file');
    const start = Date.now();
    ids(')'.repeat(300_000)); ids('https://'.repeat(50_000)); ids(`https://x${'.'.repeat(300_000)}`);
    assert.ok(Date.now() - start < 1500);
  }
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
  assert.deepEqual(main.rubric, rubric);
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
  await assert.rejects(importFile(new File([zip.slice(0, 500)], 'stub.zip')), /cut short before its index/);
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
  assert.ok(archive.report.lists.some((l) => l.list === 'Class' && l.course === 'gone' && l.state === 'failed'));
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

const PRIVATE = ['מייצרת אנרגיה', '"grade"', 'assignedGrade', 'someone', ME, '"raw"', 'file-mine-', 'My Submission', 'My work on', 'טיוטה', 'הסרטון שלי'];

test('share links leave out grades, answers and the account', async () => {
  const shared = makeShareable({ ...first.archive, meta: { ...first.archive.meta, account: 'someone' } });
  const text = JSON.stringify(await decodeSharePayload(await encodeSharePayload(shared)));
  for (const secret of [...PRIVATE, 'local_path":"']) assert.ok(!text.includes(secret), secret);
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

// ---------- found in review ----------

const reply = (body, status = 200, type = 'application/json') => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': type } });
const refuse = (status, reason) => reply({ error: { code: status, message: reason, errors: [{ reason }] } }, status);

/** One class with one assignment; `change(url, ctx)` may answer first. */
function tiny(materials, change = () => null, extra = {}) {
  return {
    transport: async (address, ctx) => {
      const url = new URL(address);
      const own = await change(url, ctx);
      if (own) return own;
      const path = url.pathname;
      if (path.endsWith('/userProfiles/me')) return reply({ id: ME });
      if (path === '/v1/courses') return reply({ courses: [{ id: 'c1', name: 'Class', ownerId: 't' }] });
      if (path.endsWith('/courseWork')) return reply({ courseWork: [{ id: 'w', title: 'W', creationTime: WHEN, workType: 'ASSIGNMENT', materials, ...extra }] });
      if (path.startsWith('/v1/')) return reply({});
      return refuse(404, 'notFound');
    }
  };
}
const driveFile = (id, title = id) => ({ driveFile: { driveFile: { id, title } } });
const onDrive = (known) => (url, ctx) => {
  const file = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname)?.[1];
  if (!known[file]) return null;
  if (url.searchParams.get('alt') === 'media') return known[file].media?.(ctx) ?? reply(known[file].text, 200, known[file].mimeType);
  return known[file].meta?.(ctx) ?? reply({ id: file, name: file, modifiedTime: 'day-1', capabilities: { canDownload: true }, ...known[file], text: undefined });
};
const soleAttachment = (archive) => attachments(archive)[0];

test('Stop while Google waits for a click ends the wait, and the next try asks again', async () => {
  const session = new GoogleSession('client', ['a']);
  let shown = 0;
  let open = false;
  session.tokenClient = { requestAccessToken: () => setTimeout(() => session.settle(open ? { access_token: 'new', expires_in: 3600 } : { error: 'popup_failed_to_open' }), 1) };
  session.onNeedClick = () => { shown += 1; return new Promise(() => {}); };
  const waiting = session.getToken();
  while (!shown) await new Promise((r) => { setTimeout(r, 1); });
  session.cancelRenewal();
  await assert.rejects(waiting, { name: 'AbortError' });
  open = true;
  assert.equal(await session.getToken(), 'new');
});

test('another person’s sign-in is never used, not even while it is being checked', async () => {
  const real = globalThis.fetch;
  const session = new GoogleSession('client', ['a']);
  Object.assign(session, { userId: 'me', accessToken: 'mine', expiresAt: 0 });
  session.tokenClient = { requestAccessToken: () => setTimeout(() => session.settle({ access_token: 'theirs', expires_in: 3600 }), 1) };
  try {
    globalThis.fetch = async () => { assert.equal(session.accessToken, 'mine'); return reply({ id: 'someone-else' }); };
    await assert.rejects(session.getToken(), /different Google account/);
    assert.equal(session.accessToken, 'mine');
    assert.equal(session.isSignedIn, false);
    globalThis.fetch = async () => reply({}, 403); // Google does not say who it is: not good enough.
    await assert.rejects(session.getToken(), /did not confirm/);
  } finally {
    globalThis.fetch = real;
  }
});

test('a class that is not in the account is reported, never called complete', async () => {
  const { archive } = await run({}, { courseFilterIds: ['999'] });
  assert.equal(archive.report.complete, false);
  assert.deepEqual(archive.report.lists.map((l) => [l.state, l.code]), [['failed', 'no_course']]);
});

test('an earlier copy never hides an error, and is never thrown away', async () => {
  const text = 'version one';
  const good = { a: { mimeType: 'text/plain', name: 'a.txt', text } };
  const old = await run(tiny([driveFile('a')], onDrive(good)));
  const file = await importFile(new File([await exportZip(old.archive, blobs(old.files))], 'x.zip'));
  const again = async (changes) => {
    const next = await run(tiny([driveFile('a')], onDrive({ a: { ...good.a, modifiedTime: 'day-2', ...changes } })), { cache: await cacheFromArchive(file) });
    const kept = soleAttachment(next.archive);
    assert.equal(await next.files.get(kept.local_path).blob.text(), text);
    return { ...kept, complete: next.archive.report.complete, retryable: retryableCount(next.archive.graph, next.archive.report) };
  };
  const down = await again({ meta: () => refuse(503, 'backendError') });
  assert.deepEqual([down.status, down.code, down.complete, down.retryable, down.modified_at], ['partial', 'busy', false, 1, 'day-1']);
  const offline = await again({ media: () => refuse(503, 'backendError') });
  assert.deepEqual([offline.status, offline.code, offline.complete], ['partial', 'busy', false]);
  const locked = await again({ capabilities: { canDownload: false } });
  assert.deepEqual([locked.status, locked.code, locked.complete], ['partial', 'download_off', false]);
  const gone = await again({ meta: () => refuse(404, 'notFound') });
  assert.equal(gone.status, 'complete');
  assert.match(gone.note, /no longer gives access/);
});

test('when Google does not say who is asking, missing drafts are reported and asked for again', async () => {
  let silent = true;
  const google = install({ transport: (url, ctx) => (silent && url.endsWith('/userProfiles/me') ? refuse(503, 'backendError') : answer(url, ctx)) });
  const session = fakeSession(google);
  const one = await scrapeClassroom({ session, includeDrive: false, courseFilterIds: ['7'] });
  const a = assembleArchive(one, { generatedAt: WHEN });
  assert.equal(a.graph.courses[0].topics[0].materials.length, 1);
  assert.ok(a.report.lists.some((l) => l.state === 'failed' && /drafts/.test(l.list)));
  silent = false;
  const b = assembleArchive(await scrapeClassroom({ session, includeDrive: false, courseFilterIds: ['7'], cache: one.cache }), { generatedAt: WHEN });
  google.restore();
  assert.equal(b.graph.courses[0].topics[0].materials.length, 2);
});

test('a link to a file that could not be read is not called a website', async () => {
  const link = (url, title) => [{ link: { url, ...(title ? { title } : {}) } }];
  const read = async (url, respond) => {
    const { archive } = await run(tiny(link(url), (u, ctx) => (u.hostname === 'files.example' ? respond(ctx) : null)));
    return { ...soleAttachment(archive), complete: archive.report.complete };
  };
  const blocked = await read('https://files.example/exam.pdf', () => { throw new TypeError('Failed to fetch'); });
  assert.deepEqual([blocked.status, blocked.code, blocked.complete], ['partial', 'linked_file', false]);
  const busy = await read('https://files.example/exam.pdf', () => reply('x', 503, 'text/html'));
  assert.deepEqual([busy.code, busy.retryable], ['linked_file_busy', true]);
  const page = await read('https://files.example/lesson', () => reply('<p>', 200, 'text/html'));
  assert.deepEqual([page.status, page.code, page.complete], ['link_only', 'web_page', true]);
  const odd = await read('https://files.example/50%.pdf', () => reply('%PDF', 200, 'application/pdf'));
  assert.deepEqual([odd.status, odd.filename], ['complete', 'file.pdf']);
});

test('a file and a folder of one name get different places', async () => {
  const folder = 'application/vnd.google-apps.folder';
  const { files, archive } = await run(tiny([driveFile('data'), driveFile('dir'), driveFile('mine')], (url) => {
    if (url.pathname === '/drive/v3/files') return reply({ files: url.searchParams.get('q').includes("'dir'") ? [{ id: 'k', name: 'k.txt', mimeType: 'text/plain' }] : [{ id: 'k2', name: 'k.txt', mimeType: 'text/plain' }] });
    return onDrive({
      data: { name: 'data', mimeType: 'application/octet-stream', text: 'x' }, dir: { name: 'data', mimeType: folder },
      mine: { name: 'My submission', mimeType: folder }, k: { name: 'k.txt', mimeType: 'text/plain', text: 'y' }, k2: { name: 'k.txt', mimeType: 'text/plain', text: 'z' }
    })(url);
  }));
  const paths = [...files.keys()].map((p) => p.split('/').slice(4).join('/')).sort();
  assert.deepEqual(paths, ['My submission (2)/k.txt', 'data', 'data (2)/k.txt']);
  assert.equal(archive.report.complete, true);
});

test('a folder that could only partly be listed keeps what it has and says so', async () => {
  const folder = (next) => tiny([driveFile('dir')], (url) => {
    if (url.pathname === '/drive/v3/files') return url.searchParams.get('pageToken') ? next(url) : reply({ files: [{ id: 'k', name: 'k.txt' }], nextPageToken: 'p2' });
    return onDrive({ dir: { mimeType: 'application/vnd.google-apps.folder' }, k: { name: 'k.txt', mimeType: 'text/plain', text: 'y' } })(url);
  });
  for (const next of [() => refuse(503, 'backendError'), () => reply({ files: [{ id: 'k', name: 'k.txt' }], nextPageToken: 'p2' })]) {
    const { archive, files } = await run(folder(next));
    assert.equal(files.size, 1);
    assert.equal(soleAttachment(archive).status, 'partial');
    assert.match(soleAttachment(archive).reason, /Only 1 files of this folder/);
    assert.equal(archive.report.complete, false);
  }
});

test('an item edited while its list is read keeps the newer text, and the counts still match', async () => {
  const item = (title, updateTime) => ({ id: 'w', title, updateTime, creationTime: WHEN });
  const { archive } = await run(tiny([], (url) => {
    if (!url.pathname.endsWith('/courseWork')) return null;
    return url.searchParams.get('pageToken') ? reply({ courseWork: [item('new', '2')] }) : reply({ courseWork: [item('old', '1')], nextPageToken: 'p2' });
  }));
  assert.equal(archive.graph.courses[0].topics[0].materials[0].title, 'new');
  assert.equal(archive.report.counts_match, true);
});

test('work on an assignment whose list failed is not said to be deleted', async () => {
  const { archive } = await run(tiny([], (url) => {
    if (url.pathname.endsWith('/courseWork')) return refuse(403, 'PERMISSION_DENIED');
    return url.pathname.endsWith('/studentSubmissions') ? reply({ studentSubmissions: [{ id: 's', courseWorkId: 'w', state: 'TURNED_IN' }] }) : null;
  }));
  assert.equal(archive.graph.courses[0].topics[0].materials[0].title, 'My work on an assignment that could not be read');
});

test('rubrics: read where Google allows it, and a refusal is stated once per class', () => {
  const lists = first.archive.report.lists.filter((l) => l.list === 'Rubrics');
  assert.deepEqual(lists.find((l) => l.course === 'היסטוריה').state, 'not_asked');
  assert.ok(lists.filter((l) => l.course !== 'היסטוריה').every((l) => l.state === 'complete'));
  assert.match(reportText(first.archive), /NOT PART OF THIS ARCHIVE[\s\S]*Rubrics in “היסטוריה”: Google does not show/);
});

test('requests: progress resets the patience, exports start over, unclear refusals pass', async () => {
  const real = globalThis.fetch;
  const session = { getToken: async () => 't', sleep: async () => {} };
  const dropping = (from, to, end) => new Response(new ReadableStream({
    pull(c) { if (from < to) { c.enqueue(new Uint8Array(1).fill(from)); from = to; } else if (end) c.close(); else c.error(new TypeError('dropped')); }
  }), { status: from ? 206 : 200 });
  try {
    let calls = 0;
    globalThis.fetch = async (_, { headers }) => {
      calls += 1;
      const from = Number(/=(\d+)/.exec(headers.Range || '=0')[1]);
      return dropping(from, from + 1, from === 19);
    };
    assert.equal((await googleFetch(session, 'https://www.googleapis.com/f', { responseType: 'blob' })).size, 20);
    assert.equal(calls, 20);
    calls = 0;
    const ranges = [];
    globalThis.fetch = async (_, { headers }) => { calls += 1; ranges.push(headers.Range); return dropping(0, 1, calls === 3); };
    assert.equal((await googleFetch(session, 'https://www.googleapis.com/e', { responseType: 'blob', resume: false })).size, 1);
    assert.deepEqual(ranges, [undefined, undefined, undefined]);
    calls = 0;
    globalThis.fetch = async () => { calls += 1; return calls < 3 ? reply('<html>Sorry', 403, 'text/html') : reply({ ok: 1 }); };
    assert.deepEqual(await googleFetch(session, 'https://www.googleapis.com/h'), { ok: 1 });
    globalThis.fetch = async () => refuse(403, 'dailyLimitExceeded');
    await assert.rejects(googleFetch(session, 'https://www.googleapis.com/q'), (err) => explain(err).code === 'daily_limit');
  } finally {
    globalThis.fetch = real;
  }
});

test('small things: extensions, class addresses, resource keys', async () => {
  assert.equal(withExtension('Unit 1.5', 'application/pdf'), 'Unit 1.5.pdf');
  assert.equal(withExtension('photo.JPEG', 'image/jpeg'), 'photo.JPEG');
  assert.equal(withExtension('list.csv', 'application/vnd.ms-excel'), 'list.csv');
  assert.equal(withExtension('main.py', 'text/x-python'), 'main.py');
  assert.equal(parseClassroomUrl('https://classroom.google.com/u/1/w/NzE/t/all'), 'NzE');
  const real = globalThis.fetch;
  const session = { getToken: async () => 't' };
  globalThis.fetch = async (_, { headers }) => reply({ key: headers['X-Goog-Drive-Resource-Keys'] });
  try {
    assert.equal((await getFileMetadata(session, 'f', { resourceKey: 'k' })).key, 'f/k');
  } finally {
    globalThis.fetch = real;
  }
});

test('the local engine gives the same attachment twice two identities', () => {
  const twice = engineParser.extractAttachments([{ link: { url: 'https://a.example' } }, { link: { url: 'https://a.example' } }], 'm');
  assert.equal(new Set(twice.map((a) => a.id)).size, 2);
});

const reopened = (loaded) => new Map([...loaded.files].map(([p, blob]) => [p, { blob }]));
const inside = async (blob, name) => (await (await readZip(blob)).entries.find((e) => e.name === name).blob()).text();

test('a .json says that the files are not in it', async () => {
  const loaded = await importFile(new File([exportJson(first.archive)], 'a.json'));
  assert.deepEqual([loaded.integrity.textOnly, loaded.integrity.complete, loaded.integrity.expected], [true, false, first.files.size]);
  const packed = await exportZip(loaded.archive, new Map());
  assert.match(await inside(packed, 'REPORT.txt'), new RegExp(`THIS COPY IS NOT WHOLE: ${first.files.size} `));
  assert.match(await inside(packed, 'README.txt'), /Files: +0/);
});

test('exporting a damaged archive again names the damage inside the new .zip', async () => {
  const { entries } = await readZip(zip);
  const [lost, hurt] = entries.filter((e) => e.name.startsWith('files/') && e.size > 100);
  const list = [];
  for (const e of entries) {
    if (e === lost) continue;
    const bytes = await bytesOf(await e.blob());
    if (e === hurt) bytes[9] ^= 1;
    list.push({ name: e.name, blob: new Blob([bytes]), crc32: crc32(bytes) });
  }
  const loaded = await importFile(new File([writeZip(list)], 'x.zip'));
  const again = await exportZip(loaded.archive, reopened(loaded));
  const report = await inside(again, 'REPORT.txt');
  assert.ok(report.includes('MISSING FROM THIS COPY (1)') && report.includes(lost.name.slice(6)));
  assert.ok(report.includes('DAMAGED IN THIS COPY (1)') && report.includes(hurt.name.slice(6)));
  const sums = await inside(again, 'CHECKSUMS.sha256');
  const right = sha(await bytesOf(await hurt.blob()));
  assert.ok(sums.includes(`${right}  ${hurt.name}`), 'any checksum tool sees the damage');
  assert.deepEqual((await importFile(new File([again], 'y.zip'))).integrity.damaged.map((d) => d.path), [hurt.name.slice(6)]);
});

test('a damaged, changed or absent main index is said, whatever else is fine', async () => {
  const { entries } = await readZip(zip);
  const pack = async (change) => {
    const list = [];
    for (const e of entries) {
      const blob = e.name === 'manifest.json' ? await change(e) : await e.blob();
      if (blob) list.push({ name: e.name, blob, crc32: blob.crc ?? crc32(await bytesOf(blob)) });
    }
    return importFile(new File([writeZip(list)], 'x.zip'));
  };
  const broken = await pack(async (e) => Object.assign(await e.blob(), { crc: 1 }));
  const absent = await pack(() => null);
  const edited = await pack(async (e) => new Blob([(await (await e.blob()).text()).replace('כל סוגי הקבצים', 'כותרת אחרת')]));
  for (const loaded of [broken, absent, edited]) {
    assert.deepEqual([loaded.integrity.complete, loaded.integrity.index.length, loaded.integrity.missing.length], [false, 1, 0]);
  }
});

test('a cut .zip from a streaming tool gives back everything before the cut', async () => {
  // Sizes after the data, as macOS and streaming tools write them.
  const parts = [];
  const { entries } = await readZip(zip);
  for (const e of entries.slice(0, 20)) {
    const data = await bytesOf(await e.blob());
    const name = new TextEncoder().encode(e.name);
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true); head.setUint16(6, 0x0808, true); head.setUint16(26, name.length, true);
    const tail = new DataView(new ArrayBuffer(16));
    tail.setUint32(0, 0x08074b50, true); tail.setUint32(4, crc32(data), true); tail.setUint32(8, data.length, true); tail.setUint32(12, data.length, true);
    parts.push(head, name, data, tail);
  }
  const loaded = await importFile(new File([new Blob(parts).slice(0, -50)], 'x.zip'));
  assert.equal(loaded.integrity.truncated, true);
  assert.equal(loaded.integrity.ok, 14); // 20 entries, less 5 documents and the one that was cut.
});

test('zeros after a good .zip, and several files of one name, do no harm', async () => {
  const padded = await importFile(new File([zip, new Uint8Array(200_000)], 'x.zip'));
  assert.deepEqual([padded.integrity.truncated, padded.integrity.complete], [false, true]);
  const { entries } = await readZip(zip);
  const list = [];
  for (const e of entries) {
    if (e.name.startsWith('files/')) list.push({ name: e.name, blob: new Blob(['stale']), crc32: crc32(new TextEncoder().encode('stale')) });
    list.push({ name: e.name, blob: await e.blob(), crc32: e.crc32 });
  }
  assert.equal((await importFile(new File([writeZip(list)], 'x.zip'))).integrity.complete, true);
});

test('a hostile archive cannot leave its folder or break the page', async () => {
  const attachment = { id: 'a', filename: 7, local_path: '../../etc/evil.txt', status: 'complete', downloaded_files: [{ local_path: '..\\..\\etc/evil.txt' }] };
  const graph = { courses: [{ id: 1, name: 5, topics: [{ id: 't', title: {}, materials: [{ id: 'm', type: 3, choices: 'abc', submissions: {}, attachments: [attachment] }] }] }] };
  const loaded = await importFile(new File([JSON.stringify({ format: 'classroom-archive', version: 2, report: { lists: {} }, graph })], 'x.json'));
  assert.equal(loaded.archive.report, undefined);
  const item = loaded.graph.courses[0].topics[0].materials[0];
  assert.deepEqual([item.type, item.choices, item.submissions, item.attachments[0].filename], ['3', [], [], '7']);
  const again = await exportZip(loaded.archive, new Map([['etc/evil.txt', { blob: new Blob(['x']) }]]));
  assert.ok((await readZip(again)).entries.every((e) => !e.name.includes('..')));
});

test('the copy for sharing keeps the class material and nothing personal', async () => {
  const shared = await exportShareZip({ ...first.archive, meta: { ...first.archive.meta, account: 'someone' } }, blobs(first.files));
  for (const { name, blob } of (await readZip(shared)).entries) {
    assert.ok(!name.includes('My submission'), name);
    if (/\.(json|txt|sha256)$/.test(name) && !name.startsWith('files/')) {
      const text = await (await blob()).text();
      for (const secret of PRIVATE) assert.ok(!text.includes(secret), `${secret} in ${name}`);
    }
  }
  const loaded = await importFile(new File([shared], 's.zip'));
  assert.equal(loaded.integrity.complete, true);
  assert.ok(loaded.files.size > 70);
  // Not even the name of an own file that was found damaged.
  const own = [...first.files.keys()].find((path) => path.includes('My submission'));
  const integrity = { damaged: [{ path: own, reason: 'x' }], index: [] };
  assert.ok(!(await inside(await exportShareZip(first.archive, blobs(first.files), { integrity }), 'manifest.json')).includes('My submission'));
});

// ---------- found in the second review ----------

/** An archive as the previous version wrote it: handed-in files under their Drive name, unmarked. */
function oldArchive() {
  const file = (id, name) => ({ id, filename: name, provider: 'drive', file_id: id, source_url: `https://drive.google.com/file/d/${id}/view`, status: 'complete', local_path: `courses/C/T/W/${name}`, bytes: 3, downloaded_files: [] });
  const item = (id, type, attachments) => ({ id, title: id, type, attachments });
  return {
    format: 'classroom-archive', version: 1, meta: {},
    graph: { generated_at: WHEN, courses: [{ id: 'c', name: 'C', topics: [{ id: 't', title: 'T', materials: [item('W', 'assignment', [file('mine', 'my essay.docx')]), item('M', 'material', [file('theirs', 'slides.pdf')])] }] }] }
  };
}
const packOld = async (damage = '') => {
  const list = [{ name: 'manifest.json', blob: new Blob([JSON.stringify(oldArchive())]) }];
  for (const name of ['my essay.docx', 'slides.pdf']) list.push({ name: `files/courses/C/T/W/${name}`, blob: new Blob(['abc']) });
  for (const e of list) e.crc32 = e.name.endsWith(damage) && damage ? 1 : crc32(await bytesOf(e.blob));
  return new File([writeZip(list)], 'old.zip');
};

test('sharing an older archive leaves out files that may be the person’s own', async () => {
  const loaded = await importFile(await packOld());
  assert.equal(hasUnmarkedWork(loaded.graph), true);
  assert.equal(hasUnmarkedWork(first.archive.graph), false);
  const shared = await exportShareZip(loaded.archive, reopened(loaded));
  assert.deepEqual((await readZip(shared)).entries.map((e) => e.name).filter((n) => n.startsWith('files/')), ['files/courses/C/T/W/slides.pdf']);
  assert.ok(!(await inside(shared, 'manifest.json')).includes('essay'));
  assert.ok(!JSON.stringify(await decodeSharePayload(await encodeSharePayload(loaded.archive))).includes('essay'));
});

test('damage in an archive without checksums, or in an index, survives another export', async () => {
  const hurt = await importFile(await packOld('slides.pdf'));
  assert.equal(hurt.integrity.damaged.length, 1);
  const again = await exportZip(hurt.archive, reopened(hurt), { integrity: hurt.integrity });
  assert.match(await inside(again, 'REPORT.txt'), /DAMAGED IN THIS COPY \(1\)/);
  assert.deepEqual((await importFile(new File([again], 'x.zip'))).integrity.damaged.map((d) => d.path), ['courses/C/T/W/slides.pdf']);

  const { entries } = await readZip(zip);
  const list = [];
  for (const e of entries) list.push({ name: e.name, blob: await e.blob(), crc32: e.name === 'manifest.json' ? 1 : e.crc32 });
  const spare = await importFile(new File([writeZip(list)], 'x.zip'));
  const packed = await exportZip(spare.archive, reopened(spare), { integrity: spare.integrity });
  assert.deepEqual((await importFile(new File([packed], 'y.zip'))).integrity.complete, false);
});

test('the copy for sharing says when Google did not give the whole class', async () => {
  const shared = await exportShareZip(first.archive, blobs(first.files));
  assert.match(await inside(shared, 'REPORT.txt'), /LISTS THAT GOOGLE DID NOT RETURN IN FULL[\s\S]*Announcements in “היסטוריה”/);
});

test('flat archives from strangers are cleaned too', async () => {
  const flat = { courses: [{ id: 'c', name: 'C' }], topics: [], materials: [{ id: 'm', course_id: 'c', title: 'M' }], attachments: [{ id: 'a', material_id: 'm', filename: 9, local_path: '../../evil.txt' }] };
  const loaded = await importFile(new File([JSON.stringify(flat)], 'x.json'));
  assert.deepEqual(soleAttachment(loaded.archive).local_path, 'evil.txt');
  assert.equal(soleAttachment(loaded.archive).filename, '9');
});

test('a file that always ends in an error is given up on, not repeated forever', async () => {
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (_, { headers }) => {
    calls += 1;
    assert.ok(calls < 100, 'still trying');
    if (headers.Range) return reply({}, 416);
    let sent = false;
    return new Response(new ReadableStream({ pull(c) { if (sent) c.error(new TypeError('dropped')); else { sent = true; c.enqueue(new Uint8Array(10)); } } }));
  };
  try {
    await assert.rejects(googleFetch({ getToken: async () => 't', sleep: async () => {} }, 'https://www.googleapis.com/f', { responseType: 'blob' }));
  } finally {
    globalThis.fetch = real;
  }
});

test('one refused rubric does not hide the others', async () => {
  const ids = Array.from({ length: 12 }, (_, i) => `w${i}`);
  const read = async (refusedIds) => {
    const { archive } = await run(tiny([], (url) => {
      if (url.pathname.endsWith('/courseWork')) return reply({ courseWork: ids.map((id) => ({ id, title: id, workType: 'ASSIGNMENT' })) });
      const id = /courseWork\/(w\d+)\/rubrics/.exec(url.pathname)?.[1];
      if (!id) return null;
      return refusedIds.includes(id) ? refuse(403, 'PERMISSION_DENIED') : reply({ rubrics: [{ id: `r-${id}`, criteria: [] }] });
    }));
    const kept = archive.graph.courses[0].topics[0].materials.filter((m) => m.rubric).length;
    return [kept, archive.report.lists.find((l) => l.list === 'Rubrics').state, archive.report.complete];
  };
  assert.deepEqual(await read(['w0']), [11, 'partial', false]);
  assert.deepEqual(await read(['w7']), [11, 'partial', false]);
  assert.deepEqual(await read(ids), [0, 'not_asked', true]);
  assert.deepEqual(await read([]), [12, 'complete', true]);
});

test('when Classroom does not name the person, Drive does, and nobody else gets in', async () => {
  const real = globalThis.fetch;
  const session = new GoogleSession('client', ['a']);
  let who = 'p1';
  let token = 0;
  session.tokenClient = { requestAccessToken: () => { token += 1; setTimeout(() => session.settle({ access_token: `t${token}`, expires_in: 3600 }), 1); } };
  globalThis.fetch = async (url) => (String(url).includes('/drive/v3/about') && who ? reply({ user: { permissionId: who, emailAddress: 'a@example.com' } }) : reply({}, 403));
  try {
    await session.signIn();
    assert.equal(session.account, 'a@example.com');
    session.dropToken('t1');
    assert.equal(await session.getToken(), 't2');
    session.dropToken('t2');
    who = 'p2';
    await assert.rejects(session.getToken(), /different Google account/);
    who = null;
    await session.signIn();
    session.expiresAt = 0;
    await assert.rejects(session.getToken(), /does not say whose account/);
  } finally {
    globalThis.fetch = real;
  }
});

test('a cut .zip with long size records gives back what came before the cut', async () => {
  const bytes = new TextEncoder().encode(JSON.stringify(oldArchive()));
  const parts = [];
  for (const [name, data] of [['manifest.json', bytes], ['files/courses/C/T/W/my essay.docx', new TextEncoder().encode('abc')], ['files/courses/C/T/W/slides.pdf', new Uint8Array(500)]]) {
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true); head.setUint16(6, 0x0808, true); head.setUint16(26, new TextEncoder().encode(name).length, true);
    const tail = new DataView(new ArrayBuffer(24));
    tail.setUint32(0, 0x08074b50, true); tail.setUint32(4, crc32(data), true); tail.setBigUint64(8, BigInt(data.length), true); tail.setBigUint64(16, BigInt(data.length), true);
    parts.push(head, name, data, tail);
  }
  const loaded = await importFile(new File([new Blob(parts).slice(0, -60)], 'x.zip'));
  assert.deepEqual([loaded.integrity.ok, loaded.integrity.truncated], [1, true]);
});

test('a retry that goes worse keeps what an earlier try had read', async () => {
  let worse = false;
  const google = install(tiny([driveFile('doc')], (url) => {
    if (url.pathname.endsWith('/courseWork')) {
      if (worse || url.searchParams.get('pageToken')) return refuse(503, 'backendError');
      return reply({ courseWork: [{ id: 'w', title: 'W', materials: [driveFile('doc')] }], nextPageToken: 'p2' });
    }
    if (url.pathname.endsWith('/export')) return !worse && url.searchParams.get('mimeType') === 'application/pdf' ? reply('%PDF', 200, 'application/pdf') : refuse(503, 'backendError');
    return onDrive({ doc: { mimeType: 'application/vnd.google-apps.document' } })(url);
  }));
  try {
    const session = fakeSession(google);
    const one = await scrapeClassroom({ session });
    worse = true;
    const two = await scrapeClassroom({ session, cache: one.cache });
    assert.deepEqual(assembleArchive(two, { generatedAt: WHEN }), assembleArchive(one, { generatedAt: WHEN }));
    assert.equal(two.files.size, 1);
  } finally {
    google.restore();
  }
});

test('a changed index is still said in a copy for sharing, and repaired damage is forgotten', async () => {
  const integrity = { damaged: [], index: [{ path: 'my name/manifest.json', reason: 'it was changed after the archive was saved' }] };
  const shared = await exportShareZip(first.archive, blobs(first.files), { integrity });
  const loaded = await importFile(new File([shared], 's.zip'));
  assert.equal(loaded.integrity.complete, false);
  assert.ok(!(await inside(shared, 'manifest.json')).includes('my name'));
  const path = first.files.keys().next().value;
  const fixed = await exportZip({ ...first.archive, losses: { damaged: [path], index: [] } }, blobs(first.files), { integrity: { damaged: [], index: [] } });
  assert.equal((await fingerprint(fixed)).sha256, (await fingerprint(zip)).sha256);
});

test('two half tries at a document or a folder add up, and never mix two versions', async () => {
  let round = 1;
  let version = 'day-1';
  const files = () => ({ doc: { mimeType: 'application/vnd.google-apps.document', modifiedTime: version }, dir: { mimeType: 'application/vnd.google-apps.folder' },
    ...Object.fromEntries(['a', 'b', 'c'].map((id) => [id, { mimeType: 'text/plain', text: id }])) });
  const google = install(tiny([driveFile('doc'), driveFile('dir')], (url, ctx) => {
    if (url.pathname.endsWith('/export')) {
      const wanted = round === 1 ? 'application/pdf' : 'wordprocessingml';
      return url.searchParams.get('mimeType').includes(wanted) ? reply(`${version} ${wanted}`, 200, 'application/pdf') : refuse(503, 'backendError');
    }
    if (url.pathname === '/drive/v3/files') {
      if (url.searchParams.get('pageToken')) return refuse(503, 'backendError');
      return reply({ files: (round === 1 ? ['a', 'b'] : ['c']).map((id) => ({ id, name: id, mimeType: 'text/plain' })), nextPageToken: 'p2' });
    }
    return onDrive(files())(url, ctx);
  }));
  try {
    const session = fakeSession(google);
    const one = await scrapeClassroom({ session });
    const states = (scraped) => attachments(assembleArchive(scraped, { generatedAt: WHEN })).map((a) => [a.title, a.status, a.downloaded_files.map((f) => f.label).join()]);
    assert.deepEqual(states(one), [['doc', 'partial', 'pdf'], ['dir', 'partial', ''], ['a', 'complete', 'original'], ['b', 'complete', 'original']]);
    round = 2;
    const two = await scrapeClassroom({ session, cache: one.cache });
    assert.deepEqual(states(two), [['doc', 'complete', 'pdf,docx'], ['dir', 'partial', ''], ['a', 'complete', 'original'], ['b', 'complete', 'original'], ['c', 'complete', 'original']]);
    assert.match(attachments(assembleArchive(two, { generatedAt: WHEN }))[1].reason, /^Only 3 files of this folder could be listed\. (?!Only)/);

    round = 1;
    const early = await scrapeClassroom({ session });
    round = 2;
    version = 'day-2';
    assert.deepEqual(states(await scrapeClassroom({ session, cache: early.cache }))[0], ['doc', 'partial', 'docx']);
  } finally {
    google.restore();
  }
});

test('a copy from an earlier archive never takes the place of a newer one', async () => {
  const text = (label) => ({ label, name: label, blob: new Blob([label]) });
  const newer = { state: 'partial', files: [text('pdf')], google_type: 'application/vnd.google-apps.document', modified_at: 'day-2' };
  const older = { state: 'partial', older: true, files: [text('pdf'), text('docx')], google_type: 'application/vnd.google-apps.document', modified_at: 'day-1' };
  assert.equal(joinTries(newer, older), newer);
  assert.equal(joinTries(older, newer), newer);
  const elsewhere = (id) => ({ state: 'partial', files: [], resolved_id: id, children: [{ id: `in ${id}`, name: 'x' }] });
  const other = elsewhere('Y');
  assert.equal(joinTries(elsewhere('X'), other), other); // A shortcut that now leads elsewhere.
  const again = { ...older };
  assert.equal(joinTries(older, again), again); // Still marked as older, never as whole.
});

test('a retry that gets fewer classes keeps the classes that were there', async () => {
  let pages = 3;
  const google = install(tiny([], (url) => {
    if (url.pathname !== '/v1/courses') return null;
    const page = Number(url.searchParams.get('pageToken') || 1);
    if (page > pages) return refuse(503, 'backendError');
    return reply({ courses: [{ id: `c${page}`, name: `Class ${page}`, ownerId: 't' }], ...(page < 3 ? { nextPageToken: String(page + 1) } : {}) });
  }));
  try {
    const session = fakeSession(google);
    for (const first of [2, 3]) {
      pages = first;
      const one = await scrapeClassroom({ session });
      pages = 1;
      const two = await scrapeClassroom({ session, cache: one.cache });
      assert.equal(two.entities.courses.length, first);
      assert.equal(two.lists.find((l) => l.list === 'Courses')?.state, 'partial'); // A new class may be on the page that failed.
      pages = 0;
      await assert.rejects(scrapeClassroom({ session, cache: one.cache }), /Could not read your list of courses/);
    }
  } finally {
    google.restore();
  }
});

test('what two tries at a list got adds up, and a new class is never dropped', async () => {
  let pages = [['a'], ['b'], ['c']];
  const google = install(tiny([], (url) => {
    if (url.pathname !== '/v1/courses') return null;
    const page = pages[Number(url.searchParams.get('pageToken') || 0)];
    if (!page) return refuse(503, 'backendError');
    const next = Number(url.searchParams.get('pageToken') || 0) + 1;
    return reply({ courses: page.map((id) => ({ id, name: id, ownerId: 't' })), ...(next < 3 ? { nextPageToken: String(next) } : {}) });
  }));
  try {
    const session = fakeSession(google);
    const one = await scrapeClassroom({ session });
    pages = [['new', 'a']];
    const two = await scrapeClassroom({ session, cache: one.cache });
    assert.deepEqual(two.entities.courses.map((c) => c.id).sort(), ['a', 'b', 'c', 'new']);
    assert.equal(two.lists.find((l) => l.list === 'Courses').state, 'partial');
  } finally {
    google.restore();
  }
});

test('a retry asks for the rubrics of assignments it only now found, and takes the newer text', async () => {
  let round = 1;
  const google = install(tiny([], (url) => {
    const one = { id: 'w1', title: round === 1 ? 'old' : 'edited', creationTime: WHEN, workType: 'ASSIGNMENT' };
    if (url.pathname.endsWith('/courseWork')) {
      if (!url.searchParams.get('pageToken')) return reply({ courseWork: [one], nextPageToken: 'p2' });
      return round < 3 ? refuse(503, 'backendError') : reply({ courseWork: [{ ...one, id: 'w2' }] });
    }
    const work = /courseWork\/(w\d)\/rubrics$/.exec(url.pathname)?.[1];
    if (work) return round === 4 && work === 'w1' ? refuse(503, 'backendError') : reply({ rubrics: [{ id: `r-${work}`, criteria: [] }] });
    return null;
  }));
  try {
    const session = fakeSession(google);
    const seen = (scraped) => scraped.entities.materials.map((m) => [m.id.split(':').pop(), m.title, Boolean(m.rubric)]).sort();
    const one = await scrapeClassroom({ session });
    assert.deepEqual(seen(one), [['w1', 'old', true]]);
    round = 2;
    const two = await scrapeClassroom({ session, cache: one.cache });
    assert.deepEqual(seen(two), [['w1', 'edited', true]]);
    round = 3;
    const three = await scrapeClassroom({ session, cache: two.cache });
    assert.deepEqual(seen(three), [['w1', 'edited', true], ['w2', 'edited', true]]);
    assert.equal(assembleArchive(three, { generatedAt: WHEN }).report.complete, true);

    round = 1;
    const first = await scrapeClassroom({ session });
    round = 4; // Now everything is listed, but the rubric that was read before is refused.
    const last = await scrapeClassroom({ session, cache: first.cache });
    assert.deepEqual(seen(last)[0], ['w1', 'edited', true]);
    assert.equal(last.lists.find((l) => l.list === 'Rubrics').state, 'partial');
  } finally {
    google.restore();
  }
});

test('half a document in an earlier archive and the other half now make a whole one', async () => {
  let wanted = 'application/pdf';
  const google = install(tiny([driveFile('doc')], (url, ctx) => {
    if (url.pathname.endsWith('/export')) return url.searchParams.get('mimeType').includes(wanted) ? reply(wanted, 200, 'application/pdf') : refuse(503, 'backendError');
    return onDrive({ doc: { mimeType: 'application/vnd.google-apps.document' } })(url, ctx);
  }));
  try {
    const session = fakeSession(google);
    const one = await scrapeClassroom({ session });
    const saved = await exportZip(assembleArchive(one, { generatedAt: WHEN }), blobs(one.files));
    wanted = 'wordprocessingml';
    const two = await scrapeClassroom({ session, cache: await cacheFromArchive(await importFile(new File([saved], 'a.zip'))) });
    const doc = soleAttachment(assembleArchive(two, { generatedAt: WHEN }));
    assert.deepEqual([doc.status, doc.downloaded_files.map((f) => f.label)], ['complete', ['pdf', 'docx']]);
  } finally {
    google.restore();
  }
});

test('damage to a file the index does not name is remembered in every later copy', async () => {
  const { archive } = await importFile(new File([zip], 'a.zip'));
  const files = new Map([...blobs(first.files), ['forgotten.txt', { blob: new Blob(['half']) }]]);
  let copy = await exportZip(archive, files, { integrity: { damaged: [{ path: 'forgotten.txt', reason: 'x' }], index: [] } });
  for (let round = 0; round < 3; round += 1) {
    const loaded = await importFile(new File([copy], 'b.zip'));
    assert.deepEqual(loaded.integrity.damaged.map((d) => d.path), ['forgotten.txt']);
    if (round === 1) loaded.files.delete('forgotten.txt'); // As when nothing of it could be unpacked.
    const seen = [];
    copy = await exportZip(loaded.archive, new Map([...loaded.files].map(([path, blob]) => [path, { blob }])), { integrity: loaded.integrity, onProblems: (p) => seen.push(...p.damaged) });
    assert.deepEqual(seen, ['forgotten.txt']);
  }
});
