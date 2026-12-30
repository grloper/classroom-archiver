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
import { normalizeArchive, decodeSharePayload, plainText, ARCHIVE_VERSION } from './format.js';
import { promisedFiles } from './exporter.js';
import { archiveAddress } from '../util/links.js';
import { drain } from '../util/streams.js';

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

/** `base` is this page: an archive beside it may be named by a short address. */
export async function importFromUrl(typed, options, base = globalThis.document?.baseURI) {
  const res = await askFor(typed, base, options?.signal);
  const file = await drain(res.body, () => options?.signal?.throwIfAborted()).catch(() => { throw new Error('The connection dropped before the whole archive arrived. Try again.'); });
  return importFile(file, options).catch((err) => {
    if (/html/i.test(res.headers.get('content-type') || '')) throw new Error(NOT_A_FILE);
    throw err;
  });
}

const NOT_A_FILE = 'That address opens a web page, not an archive. Use the address that downloads the file itself.';

/** Nothing about the reader goes along: no cookies, and no word of which page asked. */
async function askFor(typed, base, signal) {
  const address = archiveAddress(typed, base);
  const res = await fetch(address, { signal, credentials: 'omit', referrerPolicy: 'no-referrer' }).catch(() => {
    throw new Error(`${new URL(address).hostname} did not let this page read the file. Many sites only allow downloading it: download it, then open it here with “Open an archive”.`);
  });
  if (!res.ok) throw new Error(`The archive could not be read from ${new URL(address).hostname} (error ${res.status}). Check that the file is still there and open to everyone.`);
  return res;
}

/** Whether people who get a link to this address will be able to open it, and the address for that link. Reads only the start of the file. */
export async function checkAddress(typed, base = globalThis.document?.baseURI) {
  const res = await askFor(typed, base);
  if (/html/i.test(res.headers.get('content-type') || '')) throw new Error(NOT_A_FILE);
  const reader = res.body.getReader();
  const { value } = await reader.read();
  reader.cancel().catch(() => {});
  if (!(value?.[0] === 0x50 && value[1] === 0x4b) && !/^\s*\{/.test(new TextDecoder().decode(value?.slice(0, 200)).replace(/^\ufeff/, ''))) {
    throw new Error('That address does not lead to an archive. It should be the .zip or .json that was saved here.');
  }
  return archiveAddress(typed, base);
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

const newIntegrity = (expected, more = {}) => ({
  expected, ok: 0, missing: [], damaged: [], extra: [], unchecked: 0, truncated: false, textOnly: false, index: [], complete: false, ...more
});

function importJsonText(text, source) {
  const archive = parseArchive(text, source);
  const expected = promisedFiles(archive.graph).size;
  // A .json never holds files. It must not look like the whole archive.
  return new LoadedArchive(archive, new Map(), expected ? newIntegrity(expected, { textOnly: true }) : null);
}

const depth = (name) => name.split('/').length;

/** What CHECKSUMS.sha256 beside the index says: Map(name → sha256), or empty. */
async function readSums(entries, root) {
  const entry = entries.find((e) => e.name === `${root}CHECKSUMS.sha256`);
  const text = entry ? await entry.blob().then((b) => b.text()).catch(() => '') : '';
  return new Map(text.split('\n').map((line) => /^([0-9a-f]{64}) [ *](.+)$/.exec(line)).filter(Boolean).map((m) => [m[2], m[1]]));
}

/** The first readable index, preferring the full manifest and the one nearest the top. */
async function readIndex(entries, truncated) {
  const candidates = entries
    .filter((e) => /(^|\/)(manifest|master_index)\.json$/.test(e.name) && !e.name.startsWith('__MACOSX/'))
    .sort((a, b) => depth(a.name) - depth(b.name) || (a.name.endsWith('manifest.json') ? -1 : 1));
  const problems = [];
  for (const entry of candidates) {
    try {
      const blob = await entry.blob();
      const { crc32, sha256 } = await fingerprint(blob);
      if (crc32 !== entry.crc32) throw new Error('it does not match its checksum');
      const root = entry.name.slice(0, entry.name.lastIndexOf('/') + 1);
      const name = entry.name.slice(root.length);
      const sums = await readSums(entries, root);
      if (sums.has(name) && sums.get(name) !== sha256) problems.push({ path: name, reason: 'it was changed after the archive was saved' });
      if (name !== 'manifest.json' && sums.has('manifest.json') && !problems.length) problems.push({ path: 'manifest.json', reason: 'it is not in the .zip' });
      return { archive: parseArchive(await blob.text(), 'zip'), root, problems };
    } catch (err) {
      if (err.trap) throw err;
      if (err.repack) throw new Error(`This .zip cannot be opened here: ${err.message}. Unpack it with another program and pack it again as an ordinary .zip.`);
      problems.push({ path: entry.name, reason: err.message || 'it cannot be unpacked' });
    }
  }
  if (truncated && candidates.length < 2) {
    throw new Error('This .zip was cut short before its index, probably by an interrupted download or copy. The list of classes is not in it. Use another copy.');
  }
  if (problems.length) throw new Error(`This archive’s index is damaged (${problems[0].path}: ${problems[0].reason}). Use another copy of the .zip.`);
  throw new Error('This .zip is missing manifest.json / master_index.json. Is it a Classroom Archiver export?');
}

async function importZipBlob(blob, onProgress) {
  const zip = await readZip(blob);
  const entries = zip.entries.filter((e) => !e.dir);
  const { archive, root, problems } = await readIndex(entries, zip.truncated);

  // Unpacking and packing again can change how letters are encoded (macOS), so
  // names are compared in one normal form.
  const byName = new Map();
  for (const entry of entries) {
    if (!entry.name.startsWith(root)) continue;
    const name = plainText(entry.name.slice(root.length)).normalize('NFC');
    if (byName.has(name)) byName.get(name).push(entry);
    else byName.set(name, [entry]);
  }
  const clashes = new Set();
  const promised = promisedFiles(archive.graph, clashes);
  const files = new Map();
  // Damage that an earlier copy already had, noted when it was exported again.
  const before = { damaged: new Set(), index: [], ...readLosses(archive.losses) };
  const integrity = newIntegrity(promised.size, { truncated: zip.truncated, index: [...before.index, ...problems] });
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
    const copies = byName.get(`files/${key}`) || byName.get(key);
    if (!copies) { unmatched.push([path, info]); continue; }
    // A .zip may hold several files of one name. The last one counts, unless an earlier one is the right one.
    let best = null;
    for (const entry of [...copies].reverse()) {
      used.add(entry);
      const result = await check(entry, info, onBytes);
      if (!best || (best.reason && !result.reason)) best = result;
      if (!best.reason) break;
    }
    copies.forEach((entry) => used.add(entry));
    const { data, checked } = best;
    const reason = best.reason || (!info.sha256 && before.damaged.has(path) ? DAMAGED_BEFORE : null) || (clashes.has(path) ? 'An older version of the app saved two different files under this name, and only one of them is here.' : null);
    if (data) files.set(path, data);
    if (reason) integrity.damaged.push({ path, reason });
    else integrity.ok += 1;
    if (!reason && !checked) integrity.unchecked += 1;
  }
  // Some tools garble Hebrew names when they re-pack. The content still tells which file it is.
  const sizes = new Set(unmatched.filter(([, info]) => info.sha256).map(([, info]) => info.bytes));
  const bySum = new Map();
  for (const entry of entries) {
    if (used.has(entry) || !sizes.has(entry.size)) continue;
    const { data, sha256 } = await check(entry, {}, noop);
    if (!data) continue;
    if (bySum.has(sha256)) bySum.get(sha256).push({ entry, data });
    else bySum.set(sha256, [{ entry, data }]);
  }
  for (const [path, info] of unmatched) {
    const match = info.sha256 && bySum.get(info.sha256)?.shift();
    if (match) {
      used.add(match.entry);
      files.set(path, match.data);
      integrity.ok += 1;
    } else {
      integrity.missing.push({ path, reason: zip.truncated ? 'The .zip was cut off before this file.' : 'It is not in the .zip.' });
    }
  }
  for (const [name, copies] of byName) {
    const entry = copies.at(-1);
    if (!name.startsWith('files/') || used.has(entry) || name.split('/').includes('..')) continue;
    const path = name.slice('files/'.length);
    // Older archives may hold files the index forgot; keep them for the next export.
    const { data, reason: found } = await check(entry, {}, noop);
    const reason = found || (before.damaged.has(path) ? DAMAGED_BEFORE : null);
    if (data) files.set(path, data);
    if (reason) integrity.damaged.push({ path, reason });
    else integrity.extra.push({ path });
  }
  // Damage so bad that nothing of the file could be taken along.
  const named = new Set([...promised.keys(), ...files.keys(), ...integrity.damaged.map((d) => d.path)]);
  for (const path of before.damaged) if (!named.has(path)) integrity.damaged.push({ path, reason: DAMAGED_BEFORE });
  integrity.complete = !integrity.missing.length && !integrity.damaged.length && !integrity.truncated && !integrity.index.length;
  return new LoadedArchive(archive, files, integrity);
}

const DAMAGED_BEFORE = 'It was already damaged in the copy this one was made from.';

function readLosses(losses) {
  if (!losses || typeof losses !== 'object') return {};
  const index = (Array.isArray(losses.index) ? losses.index : []).map((p) => ({ path: String(p?.path), reason: String(p?.reason) }));
  return { damaged: new Set(Array.isArray(losses.damaged) ? losses.damaged : []), index };
}

/** Returns the bytes and, if they are not what they should be, why. */
async function check(entry, info, onBytes) {
  // Read once, however many paths of the index lead to it.
  entry.read ||= (async () => {
    const data = await entry.blob();
    return { data, ...(await fingerprint(data, { onBytes })) };
  })();
  let read;
  try {
    read = await entry.read;
  } catch (err) {
    if (err.trap) throw err;
    return { data: null, reason: `It could not be unpacked: ${err.message || 'its content is damaged'}.` };
  }
  const { data, size, crc32, sha256 } = read;
  if (info.sha256 ? sha256 !== info.sha256 : crc32 !== entry.crc32) {
    return { data, sha256, reason: 'Its content changed: the checksum does not match.' };
  }
  if (info.bytes != null && size !== info.bytes) return { data, sha256, reason: 'Its size does not match.' };
  return { data, sha256, checked: Boolean(info.sha256) };
}
