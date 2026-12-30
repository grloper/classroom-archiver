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
 * and kept when Google no longer lets us have it.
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
    return known ? { ...known, state: 'saved', note: 'Kept from the earlier archive. Google no longer gives access to it.' } : failure(err);
  }
  const about = {
    resolved_id: meta.id || fileId,
    name: meta.name,
    google_type: meta.mimeType,
    modified_at: meta.modifiedTime || null,
    link: meta.webViewLink || null
  };

  if (known?.state === 'saved' && known.modified_at && known.modified_at === about.modified_at) return { ...known, ...about };
  try {
    if (meta.mimeType === `${GOOGLE}folder`) {
      return { state: 'folder', files: [], ...about, children: await listFolder(session, meta, resourceKey, signal) };
    }
    if (NOTHING_TO_DOWNLOAD[meta.mimeType]) return settled('link_only', NOTHING_TO_DOWNLOAD[meta.mimeType], about);
    if (meta.capabilities?.canDownload === false) return settled('failed', 'download_off', about);
    if (meta.mimeType === `${GOOGLE}vid`) return { ...(await fetchVid(session, meta, signal)), ...about };
    if (EXPORT_TARGETS[meta.mimeType]) return { ...(await exportAll(session, meta, resourceKey, signal)), ...about };
    if (isWorkspaceFile(meta.mimeType)) return settled('link_only', 'not_exportable', about);
    return { state: 'saved', files: [await downloadOriginal(session, meta, resourceKey, signal)], ...about };
  } catch (err) {
    if (isAbort(err, signal)) throw err;
    return failure(err, about);
  }
}

async function listFolder(session, folder, resourceKey, signal) {
  const children = [];
  let pageToken;
  do {
    const url = new URL(`${DRIVE}/files`);
    url.searchParams.set('q', `'${folder.id.replace(/['\\]/g, '\\$&')}' in parents and trashed = false`);
    url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,resourceKey,webViewLink)');
    url.searchParams.set('pageSize', '1000');
    url.searchParams.set('supportsAllDrives', 'true');
    url.searchParams.set('includeItemsFromAllDrives', 'true');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const page = await googleFetch(session, url.toString(), {
      signal,
      headers: keyHeader(folder.id, folder.resourceKey || resourceKey)
    });
    children.push(...(page.files || []));
    pageToken = page.nextPageToken;
  } while (pageToken);
  const by = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  return children.sort((x, y) => by(x.name, y.name) || by(x.id, y.id));
}

async function asFile(blob, target, name) {
  const { size, sha256, crc32 } = await fingerprint(blob);
  return { label: target.label, name, mimeType: target.mimeType, blob, bytes: size, sha256, crc32 };
}

/** Bytes as uploaded. Google publishes their checksum, so a damaged download is caught and repeated. */
async function downloadOriginal(session, meta, resourceKey, signal) {
  const url = fileUrl(meta.id, '', { alt: 'media', supportsAllDrives: 'true' });
  const headers = keyHeader(meta.id, meta.resourceKey || resourceKey);
  let ext = extname(meta.name || '');
  if (!ext) ext = guessExtFromMime(meta.mimeType) ? `.${guessExtFromMime(meta.mimeType)}` : '';
  const name = extname(meta.name || '') ? meta.name : `${meta.name || meta.id}${ext}`;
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
      responseType: 'blob', signal, headers
    });
  } catch (err) {
    // Over 10 MB. Google's own export links have no such limit, but a browser
    // is not always allowed to read them, so this is one quick try.
    const link = meta.exportLinks?.[target.mimeType];
    if (err.reason !== 'exportSizeLimitExceeded' || !link) throw err;
    blob = await googleFetch(session, link, { responseType: 'blob', signal, headers, retries: 0 }).catch((second) => {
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
  const missing = problems.filter((p) => keep.includes(p.target)).map((p) => p.target.label.toUpperCase()).join(' and ');
  return { state: 'partial', files, ...why, reason: `Saved as ${files.map((f) => f.label).join(', ')}, without the ${missing} copy. ${why.reason}` };
}

/** Google Vids can only be fetched through Drive's long-running download. */
async function fetchVid(session, meta, signal) {
  const target = { label: 'mp4', extension: '.mp4', mimeType: 'video/mp4' };
  let op = await googleFetch(session, fileUrl(meta.id, '/download', { mimeType: target.mimeType }), { method: 'POST', signal });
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
