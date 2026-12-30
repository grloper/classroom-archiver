/**
 * Export/serialize an archive to shareable outputs:
 *   - a .zip (manifest, report, checksums and files/),
 *   - a metadata-only .json,
 *   - an inline share link (small archives) or a ?src= share link.
 */
import { safeSegment } from '../util/paths.js';
import { writeZip, readZip } from '../util/zip.js';
import { fingerprint } from '../util/checksum.js';
import { encodeSharePayload, decodeSharePayload, makeShareable } from './format.js';
import { eachAttachment, reportText } from './report.js';
import { config } from '../../config.js';

const noop = () => {};

export function suggestFilename(archive, ext) {
  const title = safeSegment(archive?.meta?.title || 'classroom-archive').replace(/\s+/g, '-').toLowerCase();
  const date = new Date().toISOString().slice(0, 10);
  return `${title || 'classroom-archive'}-${date}.${ext}`;
}

/**
 * Every file path the manifest promises, in classroom order. `clashes` collects
 * paths that older versions gave to two different files.
 */
export function promisedFiles(graph, clashes = new Set()) {
  const promised = new Map();
  const differ = (x, y) => (x != null && y != null && x !== y);
  eachAttachment(graph, (a) => {
    for (const f of a.downloaded_files || []) {
      if (!f.local_path) continue;
      const other = promised.get(f.local_path);
      if (other && (differ(other.sha256, f.sha256) || differ(other.bytes, f.bytes))) clashes.add(f.local_path);
      promised.set(f.local_path, f);
    }
    if (a.local_path && !promised.has(a.local_path)) promised.set(a.local_path, { local_path: a.local_path });
  });
  return promised;
}

/**
 * Build a .zip Blob. `files` is a Map(path → { blob }) of downloaded binaries
 * (may be empty for a metadata-only scrape or an imported JSON archive).
 *
 * The same archive always gives the same bytes. Before returning, the .zip is
 * read back and every file in it is compared with its checksum, so a finished
 * download is a checked one. `onProblems({ missing, damaged })` names the files
 * that were already missing or damaged in the archive being exported.
 */
export async function exportZip(archive, files = new Map(), { onProgress = noop, onProblems = noop, integrity = null } = {}) {
  archive = withLosses(archive, integrity);
  const promised = promisedFiles(archive.graph);
  const missing = [...promised.keys()].filter((path) => !files.has(path));
  const damaged = [];

  const order = [...promised.keys()].filter((path) => files.has(path));
  for (const path of files.keys()) if (!promised.has(path)) order.push(path);
  const entries = order.map((path) => ({ name: `files/${path}`, path, blob: files.get(path).blob }));

  const totalBytes = entries.reduce((sum, e) => sum + e.blob.size, 0) * 2 || 1;
  let seen = 0;
  const step = (phase) => (n) => {
    seen += n;
    const percent = Math.min(99, (seen / totalBytes) * 100);
    onProgress({ phase: 'zip', message: `${phase}… ${Math.round(percent)}%`, percent });
  };
  for (const entry of entries) {
    Object.assign(entry, await fingerprint(entry.blob, { onBytes: step('Packaging') }));
    const expected = promised.get(entry.path)?.sha256;
    // A damaged file keeps the checksum it should have, so every tool can tell.
    entry.sum = expected || entry.sha256;
    if ((expected && expected !== entry.sha256) || archive.losses?.damaged?.includes(entry.path)) damaged.push(entry.path);
  }
  for (const path of archive.losses?.damaged || []) if (!files.has(path) && !promised.has(path)) damaged.push(path);
  const lost = { missing, damaged };
  if (missing.length || damaged.length) onProblems(lost);

  const text = async (name, content) => {
    const blob = new Blob([content]);
    return { name, blob, ...(await fingerprint(blob)) };
  };
  const bare = { ...archive.graph, courses: archive.graph.courses.map(withoutRaw) };
  const documents = [
    await text('manifest.json', JSON.stringify(archive, null, 2)),
    // Also the bare graph under the Node engine's filename, for compatibility.
    await text('master_index.json', JSON.stringify(bare, null, 2)),
    await text('README.txt', readmeText(archive, entries.length)),
    await text('REPORT.txt', `\ufeff${reportText(archive, lost)}`)
  ];
  const sums = await text('CHECKSUMS.sha256', [...documents, ...entries].map((e) => `${e.sum || e.sha256}  ${e.name}\n`).join(''));
  const all = [...documents, sums, ...entries];

  const zip = writeZip(all, { date: new Date(archive.meta?.generatedAt || 0) });
  const back = await readZip(zip);
  const expected = new Map(all.map((e) => [e.name, e]));
  if (back.truncated || back.entries.length !== all.length) throw new Error('The .zip failed its own check. Please try again.');
  for (const entry of back.entries) {
    const got = await fingerprint(await entry.blob(), { onBytes: step('Checking') });
    if (got.sha256 !== expected.get(entry.name)?.sha256) throw new Error(`“${entry.name}” failed the check inside the .zip. Please try again.`);
  }
  onProgress({ phase: 'zip', message: 'Checked 100%', percent: 100 });
  return zip;
}

function withoutRaw({ raw, ...node }) {
  void raw;
  if (node.topics) node.topics = node.topics.map(withoutRaw);
  if (node.materials) node.materials = node.materials.map(withoutRaw);
  if (node.submissions) node.submissions = node.submissions.map(withoutRaw);
  return node;
}

/**
 * What was found damaged when the archive was opened is written into the new
 * copy. Otherwise a second export would give the damaged bytes fresh checksums.
 */
function withLosses(archive, integrity) {
  if (!integrity) return archive;
  const copy = { ...archive };
  delete copy.losses; // What the file said when it was opened is in `integrity`, checked anew.
  if (!integrity.damaged.length && !integrity.index.length) return copy;
  return { ...copy, losses: { damaged: integrity.damaged.map((d) => d.path), index: integrity.index } };
}

/** A .zip to give to other people: the class material, without grades, own work, drafts or the account. */
export function exportShareZip(archive, files, { integrity = null, ...options } = {}) {
  const shareable = makeShareable(archive, { keepFiles: true });
  const promised = promisedFiles(shareable.graph);
  // Even the name of a file that was left out is nobody else's business.
  const known = integrity && { damaged: integrity.damaged.filter((d) => promised.has(d.path)), index: integrity.index.map((d) => ({ ...d, path: d.path.split('/').pop() })) };
  return exportZip(shareable, new Map([...files].filter(([path]) => promised.has(path))), { ...options, integrity: known });
}

/** Metadata-only JSON export (references, no binaries). */
export function exportJson(archive) {
  return new Blob([JSON.stringify(archive, null, 2)], { type: 'application/json' });
}

export function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // A multi-gigabyte save can take minutes, and revoking the address would cut it short.
  setTimeout(() => URL.revokeObjectURL(url), 30 * 60_000);
}

/**
 * Try to build a self-contained inline share link (archive encoded in the URL).
 * Returns { ok, url } or { ok:false, reason } when the archive is too large.
 */
export async function buildInlineShareLink(archive, baseUrl = location.origin + location.pathname) {
  const encoded = await encodeSharePayload(archive);
  const approxBytes = encoded.length;
  if (approxBytes > config.maxInlineShareBytes) {
    return {
      ok: false,
      reason: `This archive is too large for a compressed inline link (${Math.round(approxBytes / 1024)} KB). ` +
        `Download the copy for sharing (Export), host it on Drive, Dropbox, or GitHub, then share a “?src=” link to the file.`
    };
  }
  // Better to say it here than to the person who gets the link.
  const opens = await decodeSharePayload(encoded).then(() => true, () => false);
  if (!opens) return { ok: false, reason: 'This archive holds too much for a link. Use Export → Download a copy for sharing.' };
  return { ok: true, url: `${stripHash(baseUrl)}#/view?data=${encoded}` };
}

/** Build a viewer link that loads an archive hosted at `srcUrl`. */
export function buildSrcShareLink(srcUrl, baseUrl = location.origin + location.pathname) {
  return `${stripHash(baseUrl)}#/view?src=${encodeURIComponent(srcUrl)}`;
}

function stripHash(url) {
  const i = url.indexOf('#');
  return i === -1 ? url : url.slice(0, i);
}

function readmeText(archive, held) {
  const c = archive?.meta?.counts || {};
  return [
    `${archive?.meta?.app || 'Classroom Archiver'} — exported archive`,
    ``,
    `Title:      ${archive?.meta?.title || '(untitled)'}`,
    `Generated:  ${archive?.meta?.generatedAt || ''}`,
    `Courses:    ${c.courses ?? 0}`,
    `Items:      ${c.materials ?? 0}`,
    `Files:      ${held}`,
    ``,
    `HOW TO VIEW`,
    `-----------`,
    `1. Open the Classroom Archiver web app.`,
    `2. Choose "Open an archive" and drop this .zip file in.`,
    `   Everything (courses, topics, assignments, and the files in /files) loads`,
    `   locally in your browser. Nothing is uploaded.`,
    ``,
    `CONTENTS`,
    `--------`,
    `manifest.json      Full archive (metadata + structure).`,
    `master_index.json  The course graph (compatible with the CLI engine).`,
    `REPORT.txt         What was saved, what was not, and why.`,
    `CHECKSUMS.sha256   SHA-256 of every file (check with: sha256sum -c CHECKSUMS.sha256).`,
    `files/             Downloaded files, organized by course/topic/item.`,
    ``
  ].join('\n');
}
