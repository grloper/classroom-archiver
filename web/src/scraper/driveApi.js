/**
 * Google Drive REST client (browser).
 *
 * `fetchDriveItem` turns one Drive id into a result with exactly one state:
 *   saved      every expected copy is here and its checksum matches Google's
 *   partial    a copy is here, but another expected copy is missing
 *   link_only  this kind of file has nothing to download
 *   failed     nothing could be saved; the reason says why
 *   folder     a folder; its children are listed for the caller to fetch
 */
import { googleFetch, GoogleApiError, isAbort, sleep } from './googleFetch.js';
import { explain, REASONS } from './reasons.js';
import { extname } from '../util/paths.js';
import { fingerprint } from '../util/checksum.js';

const DRIVE = 'https://www.googleapis.com/drive/v3';
const GOOGLE = 'application/vnd.google-apps.';
const OFFICE = 'application/vnd.openxmlformats-officedocument.';

const pdf = { label: 'pdf', extension: '.pdf', mimeType: 'application/pdf' };

/**
 * Copies saved for each Google type: `keep` lists the ones we always want (the
 * first is shown in the viewer, the second keeps it editable), `instead` the
 * smaller formats to fall back to when all of them pass the 10 MB export limit.
 * https://developers.google.com/workspace/drive/api/guides/ref-export-formats
 */
export const EXPORT_TARGETS = {
  [`${GOOGLE}document`]: {
    keep: [pdf, { label: 'docx', extension: '.docx', mimeType: `${OFFICE}wordprocessingml.document` }],
    instead: [
      { label: 'markdown', extension: '.md', mimeType: 'text/markdown' },
      { label: 'text', extension: '.txt', mimeType: 'text/plain' }
    ]
  },
  [`${GOOGLE}presentation`]: {
    keep: [pdf, { label: 'pptx', extension: '.pptx', mimeType: `${OFFICE}presentationml.presentation` }],
    instead: [{ label: 'text', extension: '.txt', mimeType: 'text/plain' }]
  },
  [`${GOOGLE}spreadsheet`]: {
    keep: [{ label: 'xlsx', extension: '.xlsx', mimeType: `${OFFICE}spreadsheetml.sheet` }],
    instead: [pdf, { label: 'csv (first sheet only)', extension: '.csv', mimeType: 'text/csv' }]
  },
  [`${GOOGLE}drawing`]: {
    keep: [
      { label: 'png', extension: '.png', mimeType: 'image/png' },
      { label: 'svg', extension: '.svg', mimeType: 'image/svg+xml' }
    ],
    instead: [pdf]
  },
  [`${GOOGLE}jam`]: { keep: [pdf], instead: [] },
  [`${GOOGLE}script`]: {
    keep: [{ label: 'json', extension: '.json', mimeType: `${GOOGLE}script+json` }],
    instead: []
  }
};

const NOTHING_TO_DOWNLOAD = { [`${GOOGLE}form`]: 'form', [`${GOOGLE}site`]: 'online_only', [`${GOOGLE}map`]: 'online_only' };
const FIELDS =
  'id,name,mimeType,size,md5Checksum,sha256Checksum,modifiedTime,webViewLink,resourceKey,exportLinks,' +
  'capabilities(canDownload),shortcutDetails(targetId,targetMimeType,targetResourceKey)';

export function isWorkspaceFile(mimeType) {
  return typeof mimeType === 'string' && mimeType.startsWith(GOOGLE);
}

/** Older link-shared files open only with the resource key found in their link. */
const keyHeader = (id, key) => (key ? { 'X-Goog-Drive-Resource-Keys': `${id}/${key}` } : {});

function fileUrl(fileId, suffix = '', params = {}) {
  const url = new URL(`${DRIVE}/files/${encodeURIComponent(fileId)}${suffix}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
}

export async function getFileMetadata(session, fileId, { signal, resourceKey } = {}) {
  return googleFetch(session, fileUrl(fileId, '', { supportsAllDrives: 'true', fields: FIELDS }), {
    signal,
    headers: keyHeader(fileId, resourceKey)
  });
}

export function guessExtFromMime(mime) {
  if (!mime) return null;
  const m = mime.toLowerCase();
  if (m.includes('pdf')) return 'pdf';
  if (m.includes('wordprocessingml')) return 'docx';
  if (m.includes('msword')) return 'doc';
  if (m.includes('presentationml')) return 'pptx';
  if (m.includes('ms-powerpoint')) return 'ppt';
  if (m.includes('spreadsheetml')) return 'xlsx';
  if (m.includes('ms-excel')) return 'xls';
  if (m.includes('html')) return 'html';
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg';
  if (m.includes('png')) return 'png';
  if (m.includes('gif')) return 'gif';
  if (m.includes('svg')) return 'svg';
  if (m.includes('webp')) return 'webp';
  if (m.includes('heic')) return 'heic';
  if (m.includes('video/mp4')) return 'mp4';
  if (m.includes('audio/mpeg')) return 'mp3';
  if (m.includes('zip')) return 'zip';
  if (m.includes('csv')) return 'csv';
  if (m.includes('json')) return 'json';
  if (m.includes('text/plain')) return 'txt';
  return null;
}

const settled = (state, code, extra = {}) => ({ state, files: [], ...REASONS[code], ...extra });
const failure = (err, extra = {}) => ({ state: 'failed', files: [], ...explain(err), ...extra });

/**
 * `known` is an earlier copy of the same file (from this run or from an archive
 * the person continues). It is reused when Google shows the file is unchanged,
 * and kept, openly marked as older, when the current version cannot be had.
 */
export async function fetchDriveItem(session, { fileId, resourceKey, known }, { signal } = {}) {
  let meta;
  try {
    meta = await getFileMetadata(session, fileId, { signal, resourceKey });
    for (let hop = 0; meta.shortcutDetails?.targetId && hop < 5; hop += 1) {
      const target = meta.shortcutDetails;
      const shortcutName = meta.name;
      meta = await getFileMetadata(session, target.targetId, { signal, resourceKey: target.targetResourceKey });
      meta = { ...meta, name: meta.name || shortcutName, resourceKey: meta.resourceKey || target.targetResourceKey };
    }
  } catch (err) {
    if (isAbort(err, signal)) throw err;
    const why = explain(err);
    if (known?.state === 'saved' && ['no_access', 'not_allowed'].includes(why.code)) {
      return { ...known, note: 'Kept from the earlier archive. Google no longer gives access to it.' };
    }
    return orOlder(failure(err), known);
  }
  const about = {
    resolved_id: meta.id || fileId,
    name: meta.name,
    google_type: meta.mimeType,
    modified_at: meta.modifiedTime || null,
    link: meta.webViewLink || null
  };

  // The earlier archive may have passed through other hands. Google's own checksum tells whether
  // its copy is the real one. Google gives none for its own documents; there only the date can be compared.
  const changed = meta.sha256Checksum && !(known?.files.length === 1 && known.files[0].sha256 === meta.sha256Checksum);
  if (known?.state === 'saved' && known.modified_at && known.modified_at === about.modified_at && !changed) return { ...known, ...about };
  try {
    if (meta.mimeType === `${GOOGLE}folder`) return { ...(await listFolder(session, meta, resourceKey, signal)), ...about };
    if (NOTHING_TO_DOWNLOAD[meta.mimeType]) return settled('link_only', NOTHING_TO_DOWNLOAD[meta.mimeType], about);
    if (meta.capabilities?.canDownload === false) return orOlder(settled('failed', 'download_off', about), known);
    if (meta.mimeType === `${GOOGLE}vid`) return { ...(await fetchVid(session, meta, resourceKey, signal)), ...about };
    if (EXPORT_TARGETS[meta.mimeType]) {
      const result = { ...(await exportAll(session, meta, resourceKey, signal)), ...about };
      return result.state === 'partial' ? joinTries(known, result) : orOlder(result, known);
    }
    if (isWorkspaceFile(meta.mimeType)) return settled('link_only', 'not_exportable', about);
    return { state: 'saved', files: [await downloadOriginal(session, meta, resourceKey, signal)], ...about };
  } catch (err) {
    if (isAbort(err, signal)) throw err;
    return orOlder(failure(err, about), known);
  }
}

/** Nothing new could be saved: the copy we already have is better than none, but it may be out of date. */
function orOlder(result, known) {
  if (result.state !== 'failed' || !known?.files.length) return result;
  return {
    ...result, files: known.files, state: 'partial', older: true, modified_at: known.modified_at,
    reason: `The copy from the earlier archive is kept and may be out of date. The current one was not saved: ${result.reason}`
  };
}

/** A folder's files. If only some could be listed, those are still used and the rest is reported. */
async function listFolder(session, folder, resourceKey, signal) {
  const children = new Map();
  const seen = new Set();
  let pageToken;
  let why = null;
  do {
    const url = new URL(`${DRIVE}/files`);
    url.searchParams.set('q', `'${folder.id.replace(/['\\]/g, '\\$&')}' in parents and trashed = false`);
    url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,resourceKey,webViewLink)');
    url.searchParams.set('pageSize', '1000');
    url.searchParams.set('supportsAllDrives', 'true');
    url.searchParams.set('includeItemsFromAllDrives', 'true');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    try {
      const page = await googleFetch(session, url.toString(), {
        signal,
        headers: keyHeader(folder.id, folder.resourceKey || resourceKey)
      });
      for (const file of page.files || []) children.set(file.id, file);
      seen.add(pageToken);
      pageToken = page.nextPageToken;
      if (pageToken && seen.has(pageToken)) throw new Error('Google kept returning the same page.');
    } catch (err) {
      if (isAbort(err, signal) || !children.size) throw err;
      why = explain(err);
      break;
    }
  } while (pageToken);
  if (!why) return { state: 'folder', files: [], children: byName(children) };
  return someChildren({ ...why, children: byName(children) });
}

function byName(children) {
  const by = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  return [...children.values()].sort((x, y) => by(x.name, y.name) || by(x.id, y.id));
}

function someChildren({ cause, ...why }) {
  const because = cause || why.reason;
  return { ...why, state: 'partial', files: [], cause: because, reason: `Only ${why.children.length} files of this folder could be listed. ${because}` };
}

async function asFile(blob, target, name) {
  const { size, sha256, crc32 } = await fingerprint(blob);
  return { label: target.label, name, mimeType: target.mimeType, blob, bytes: size, sha256, crc32 };
}

const SPELLINGS = { pdf: ['pdf'], png: ['png'], jpg: ['jpg', 'jpeg', 'jpe', 'jfif'], mp4: ['mp4', 'm4v'] };

/** "Unit 1.5" is a PDF without an extension, not a file of type ".5". */
export function withExtension(name, mimeType) {
  const has = extname(name).slice(1).toLowerCase();
  const needs = guessExtFromMime(mimeType);
  if (!needs || (has && !/^\d+$/.test(has) && (SPELLINGS[needs] || [has]).includes(has))) return name;
  return `${name}.${needs}`;
}

/** Bytes as uploaded. Google publishes their checksum, so a damaged download is caught and repeated. */
async function downloadOriginal(session, meta, resourceKey, signal) {
  const url = fileUrl(meta.id, '', { alt: 'media', supportsAllDrives: 'true' });
  const headers = keyHeader(meta.id, meta.resourceKey || resourceKey);
  const name = withExtension(meta.name || meta.id, meta.mimeType);
  const target = { label: 'original', mimeType: meta.mimeType || 'application/octet-stream' };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const blob = await googleFetch(session, url, { responseType: 'blob', signal, headers });
    const file = await asFile(blob, target, name);
    const sizeOk = meta.size == null || Number(meta.size) === file.bytes;
    const sumOk = !meta.sha256Checksum || meta.sha256Checksum === file.sha256;
    if (sizeOk && sumOk) return { ...file, verified: Boolean(meta.sha256Checksum) };
    // The owner may have replaced the file while we were reading it.
    const fresh = await getFileMetadata(session, meta.id, { signal, resourceKey: meta.resourceKey || resourceKey });
    Object.assign(meta, { size: fresh.size, sha256Checksum: fresh.sha256Checksum, modifiedTime: fresh.modifiedTime });
  }
  const err = new GoogleApiError('The checksum did not match Google’s after three downloads.');
  err.code = 'damaged';
  throw err;
}

async function exportOne(session, meta, target, resourceKey, signal) {
  const headers = keyHeader(meta.id, meta.resourceKey || resourceKey);
  const name = `${meta.name || meta.id}${target.extension}`;
  let blob;
  try {
    blob = await googleFetch(session, fileUrl(meta.id, '/export', { mimeType: target.mimeType }), {
      responseType: 'blob', signal, headers, resume: false // Google makes each export anew.
    });
  } catch (err) {
    // Over 10 MB. Google's own export links have no such limit, but a browser
    // is not always allowed to read them, so this is one quick try.
    const link = meta.exportLinks?.[target.mimeType];
    if (err.reason !== 'exportSizeLimitExceeded' || !link) throw err;
    blob = await googleFetch(session, link, { responseType: 'blob', signal, headers, retries: 0, resume: false }).catch((second) => {
      throw isAbort(second, signal) ? second : err;
    });
  }
  if (!blob.size) throw new GoogleApiError('Google returned an empty export.', { status: 500 });
  return asFile(blob, target, name);
}

async function exportAll(session, meta, resourceKey, signal) {
  const { keep, instead } = EXPORT_TARGETS[meta.mimeType];
  const files = [];
  const problems = [];
  const attempt = async (target) => {
    try {
      files.push(await exportOne(session, meta, target, resourceKey, signal));
      return true;
    } catch (err) {
      if (isAbort(err, signal)) throw err;
      problems.push({ target, ...explain(err) });
      return false;
    }
  };
  for (const target of keep) await attempt(target);
  if (!files.length && problems.every((p) => p.code === 'too_big_to_export')) {
    for (const target of instead) if (await attempt(target)) break;
  }
  if (!problems.length) return { state: 'saved', files };
  const why = { ...(problems.find((p) => p.retryable) || problems[0]), target: undefined };
  if (!files.length) return { state: 'failed', files, ...why };
  return someCopies(meta.mimeType, files, why);
}

/** Some of the copies we always want are here, but not all. */
function someCopies(googleType, files, { cause, ...why }) {
  const missing = EXPORT_TARGETS[googleType].keep.filter((t) => !files.some((f) => f.label === t.label)).map((t) => t.label.toUpperCase());
  const because = cause || why.reason;
  return { ...why, state: 'partial', files, cause: because, reason: `Saved as ${files.map((f) => f.label).join(', ')}, without the ${missing.join(' and ')} copy. ${because}` };
}

/**
 * Two tries at one file or folder, neither of them whole: what each of them got
 * belongs in the archive. Copies of two versions of a document are not mixed.
 */
export function joinTries(earlier, now) {
  if (!earlier || !['failed', 'partial'].includes(now.state)) return now;
  if (now.state === 'failed' || (now.older && !earlier.older)) return earlier;
  if (now.older || (now.resolved_id && earlier.resolved_id && now.resolved_id !== earlier.resolved_id)) return now;
  if (now.children && earlier.children) {
    const children = byName(new Map([...earlier.children, ...now.children].map((c) => [c.id, c])));
    return someChildren({ ...now, children });
  }
  const targets = EXPORT_TARGETS[now.google_type];
  if (!targets || !now.modified_at || now.modified_at !== earlier.modified_at) return now;
  const all = new Map([...earlier.files, ...now.files].map((f) => [f.label, f]));
  const order = [...targets.keep, ...targets.instead].map((t) => t.label);
  const files = [...all.values()].sort((a, b) => order.indexOf(a.label) - order.indexOf(b.label));
  if (targets.keep.some((t) => !all.has(t.label))) return someCopies(now.google_type, files, now);
  const { resolved_id, name, google_type, modified_at, link } = now;
  return { state: 'saved', files, resolved_id, name, google_type, modified_at, link };
}

/** Google Vids can only be fetched through Drive's long-running download. */
async function fetchVid(session, meta, resourceKey, signal) {
  const headers = keyHeader(meta.id, meta.resourceKey || resourceKey);
  const target = { label: 'mp4', extension: '.mp4', mimeType: 'video/mp4' };
  let op = await googleFetch(session, fileUrl(meta.id, '/download', { mimeType: target.mimeType }), { method: 'POST', signal, headers });
  for (let i = 0; !op.done && i < 60; i += 1) {
    await (session.sleep || sleep)(5000, signal);
    op = await googleFetch(session, `${DRIVE}/operations/${encodeURIComponent(op.name)}`, { signal });
  }
  if (!op.response?.downloadUri) {
    throw new GoogleApiError(op.error?.message || 'Google did not finish preparing the video.', { status: op.done ? 400 : 503 });
  }
  const blob = await googleFetch(session, op.response.downloadUri, { responseType: 'blob', signal, retries: 2 });
  return { state: 'saved', files: [await asFile(blob, target, `${meta.name || meta.id}.mp4`)] };
}
