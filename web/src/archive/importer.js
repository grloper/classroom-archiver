/**
 * Load an archive from a dropped/picked file, a hosted URL, or a share link.
 * Produces a LoadedArchive that the viewer renders; binary files (from a .zip)
 * are resolved to object URLs on demand and cleaned up on dispose().
 *
 * Every file is compared with what the manifest says about it. The outcome is
 * in `loaded.integrity`; a damaged archive still opens, and says exactly which
 * files are missing or damaged.
 */
import { readZip } from '../util/zip.js';
import { fingerprint } from '../util/checksum.js';
import { normalizeArchive, decodeSharePayload, ARCHIVE_VERSION } from './format.js';
import { promisedFiles } from './exporter.js';

const noop = () => {};

export class LoadedArchive {
  constructor(archive, files = new Map(), integrity = null) {
    this.archive = archive;
    this.files = files; // Map(relativePath → Blob)
    this.integrity = integrity; // null when there was nothing to check
    this._urls = new Map();
  }

  get graph() {
    return this.archive.graph;
  }

  get meta() {
    return this.archive.meta;
  }

  get hasFiles() {
    return this.files.size > 0;
  }

  /**
   * Resolve an attachment's local_path to a viewable object URL, or null.
   * `type` decides how the browser treats the bytes, whatever they claim to be.
   */
  resolve(localPath, type = '') {
    const blob = this.fileBlob(localPath);
    if (!blob) return null;
    const key = `${type}\n${normalizeKey(localPath)}`;
    if (!this._urls.has(key)) this._urls.set(key, URL.createObjectURL(type ? blob.slice(0, blob.size, type) : blob));
    return this._urls.get(key);
  }

  fileBlob(localPath) {
    if (!localPath) return null;
    return this.files.get(localPath) || this.files.get(normalizeKey(localPath)) || null;
  }

  dispose() {
    for (const url of this._urls.values()) URL.revokeObjectURL(url);
    this._urls.clear();
  }
}

function normalizeKey(localPath) {
  return String(localPath).replace(/^\.?\/+/, '').replace(/^files\//, '');
}

export async function importFile(file, { onProgress = noop } = {}) {
  // Look at the content, not the name: downloads get renamed.
  const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  if (head[0] === 0x50 && head[1] === 0x4b) return importZipBlob(file, onProgress);
  if ((file.name || '').toLowerCase().endsWith('.zip')) {
    throw new Error(file.size ? 'This .zip is damaged from its very start. Download or copy it again.' : 'This .zip is empty. Download or copy it again.');
  }
  return importJsonText(await file.text(), (file.name || '').toLowerCase().endsWith('.json') ? 'json' : 'file');
}

export async function importFromUrl(url, options) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load archive (${res.status} ${res.statusText}).`);
  return importFile(await res.blob(), options);
}

export async function importFromShareData(encoded) {
  const archive = await decodeSharePayload(encoded);
  return new LoadedArchive(archive, new Map());
}

function parseArchive(text, source) {
  let obj;
  try {
    obj = JSON.parse(text.replace(/^\ufeff/, ''));
  } catch {
    throw new Error('That file is not valid JSON. Expected a Classroom Archiver export or master_index.json.');
  }
  if (Number(obj?.version) > ARCHIVE_VERSION) {
    throw new Error('This archive was made by a newer version of the app. Reload this page to update, then open it again.');
  }
  return normalizeArchive(obj, { source });
}

function importJsonText(text, source) {
  return new LoadedArchive(parseArchive(text, source), new Map());
}

const depth = (name) => name.split('/').length;

/** The first readable index, preferring the full manifest and the one nearest the top. */
async function readIndex(entries) {
  const candidates = entries
    .filter((e) => /(^|\/)(manifest|master_index)\.json$/.test(e.name) && !e.name.startsWith('__MACOSX/'))
    .sort((a, b) => depth(a.name) - depth(b.name) || (a.name.endsWith('manifest.json') ? -1 : 1));
  const problems = [];
  for (const entry of candidates) {
    try {
      const blob = await entry.blob();
      const { crc32 } = await fingerprint(blob);
      if (crc32 !== entry.crc32) throw new Error('it does not match its checksum');
      const root = entry.name.slice(0, entry.name.lastIndexOf('/') + 1);
      return { archive: parseArchive(await blob.text(), 'zip'), root, problems };
    } catch (err) {
      problems.push({ path: entry.name, reason: err.message });
    }
  }
  if (problems.length) throw new Error(`This archive’s index is damaged (${problems[0].path}: ${problems[0].reason}). Use another copy of the .zip.`);
  throw new Error('This .zip is missing manifest.json / master_index.json. Is it a Classroom Archiver export?');
}

async function importZipBlob(blob, onProgress) {
  const zip = await readZip(blob);
  const entries = zip.entries.filter((e) => !e.dir);
  const { archive, root, problems } = await readIndex(entries);

  // Unpacking and packing again can change how letters are encoded (macOS), so
  // names are compared in one normal form.
  const byName = new Map();
  for (const entry of entries) {
    if (!entry.name.startsWith(root)) continue;
    const name = entry.name.slice(root.length).normalize('NFC');
    if (!byName.has(name)) byName.set(name, entry);
  }
  const promised = promisedFiles(archive.graph);
  const files = new Map();
  const integrity = { expected: promised.size, ok: 0, missing: [], damaged: [], extra: [], unchecked: 0, truncated: zip.truncated, index: problems };
  const used = new Set();
  const total = [...promised.values()].reduce((sum, f) => sum + (Number(f.bytes) || 0), 0) || 1;
  let seen = 0;
  const onBytes = (n) => {
    seen += n;
    onProgress({ message: `Checking files… ${Math.min(100, Math.round((seen / total) * 100))}%` });
  };

  const unmatched = [];
  for (const [path, info] of promised) {
    const key = normalizeKey(path).normalize('NFC');
    // The Node engine keeps its files beside the index rather than in files/.
    const entry = byName.get(`files/${key}`) || byName.get(key);
    if (!entry) { unmatched.push([path, info]); continue; }
    used.add(entry);
    const { data, reason, checked } = await check(entry, info, onBytes);
    if (data) files.set(normalizeKey(path), data);
    if (reason) integrity.damaged.push({ path, reason });
    else integrity.ok += 1;
    if (!reason && !checked) integrity.unchecked += 1;
  }
  // Some tools garble Hebrew names when they re-pack. The content still tells which file it is.
  for (const [path, info] of unmatched) {
    let match = null;
    for (const entry of info.sha256 ? entries : []) {
      if (used.has(entry) || entry.size !== info.bytes) continue;
      const { data, reason } = await check(entry, info, noop);
      if (data && !reason) { match = { entry, data }; break; }
    }
    if (match) {
      used.add(match.entry);
      files.set(normalizeKey(path), match.data);
      integrity.ok += 1;
    } else {
      integrity.missing.push({ path, reason: zip.truncated ? 'The .zip was cut off before this file.' : 'It is not in the .zip.' });
    }
  }
  for (const [name, entry] of byName) {
    if (!name.startsWith('files/') || used.has(entry)) continue;
    integrity.extra.push({ path: name });
    // Older archives may hold files the index forgot; keep them for the next export.
    const { data } = await check(entry, {}, noop);
    if (data) files.set(name.slice('files/'.length), data);
  }
  integrity.complete = !integrity.missing.length && !integrity.damaged.length && !integrity.truncated;
  return new LoadedArchive(archive, files, integrity);
}

/** Returns the bytes and, if they are not what they should be, why. */
async function check(entry, info, onBytes) {
  let data;
  try {
    data = await entry.blob();
  } catch (err) {
    return { data: null, reason: `It could not be unpacked: ${err.message}.` };
  }
  const { size, crc32, sha256 } = await fingerprint(data, { onBytes });
  if (info.sha256 ? sha256 !== info.sha256 : crc32 !== entry.crc32) {
    return { data, reason: 'Its content changed: the checksum does not match.' };
  }
  if (info.bytes != null && size !== info.bytes) return { data, reason: 'Its size does not match.' };
  return { data, checked: Boolean(info.sha256) };
}
