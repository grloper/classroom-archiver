/**
 * The portable archive format shared by the scraper, the serializer and the
 * viewer. Pure and Node-importable so it can be unit-tested.
 *
 * Envelope:
 *   {
 *     format: 'classroom-archive',
 *     version: 2,
 *     meta:  { app, appVersion, generatedAt, source, account, counts },
 *     report: { complete, from_google, in_archive, attachments, lists, … }   // version 2
 *     graph: { generated_at, courses: [ { …, topics: [ { …, materials: [ { …, attachments } ] } ] } ] }
 *   }
 *
 * `graph` is deliberately identical to the Node engine's `output/master_index.json`
 * (see src/storage/database.js#getCoursesGraph), so files from either tool load
 * in the same viewer with no conversion.
 */
import { buildReport } from './report.js';
import { parseUrl } from '../util/links.js';
import { encodeBase64Url, decodeBase64Url, compressString, decompressString, bytesToBase64Url, base64UrlToBytes } from '../util/base64.js';

export const ARCHIVE_FORMAT = 'classroom-archive';
/** 2 adds checksums, per-item states and the report. Version 1 files still open. */
export const ARCHIVE_VERSION = 2;

/** Copy without the keys that are only bookkeeping for the scraper. */
function omit(object, ...keys) {
  const copy = { ...object };
  for (const key of keys) delete copy[key];
  return copy;
}

/** Copy with only these keys, as far as they are there. */
function pick(object, keys) {
  const copy = {};
  for (const key of keys) if (Object.hasOwn(object, key)) copy[key] = object[key];
  return copy;
}

/** Plain code-unit order: the same on every computer, unlike localeCompare. */
const compare = (x, y) => (x < y ? -1 : x > y ? 1 : 0);

/**
 * Build the nested courses graph from flat normalized entities. Every field an
 * entity carries is kept, including `raw`, Google's own untouched answer.
 */
export function buildGraph({ courses = [], topics = [], materials = [], attachments = [] }, generatedAt) {
  const attachmentsByMaterial = new Map();
  for (const a of attachments) {
    const list = attachmentsByMaterial.get(a.material_id) || [];
    list.push({
      ...omit(a, 'material_id', 'raw', 'ancestors'),
      local_path: a.local_path ?? null,
      file_id: a.file_id ?? null,
      source_url: a.source_url ?? null,
      download_url: a.download_url ?? null,
      status: a.status ?? 'pending',
      bytes: a.bytes ?? null,
      skipped_reason: a.skipped_reason ?? null,
      downloaded_files: a.downloaded_files ?? (a.raw && a.raw.downloaded_files) ?? []
    });
    attachmentsByMaterial.set(a.material_id, list);
  }

  const topicKeys = new Set(topics.map((t) => `${t.course_id}\n${t.id}`));
  const materialsByTopic = new Map();
  for (const m of materials) {
    // An item whose topic is unknown must still appear somewhere.
    const known = m.topic_id && topicKeys.has(`${m.course_id}\n${m.topic_id}`);
    const topicKey = `${m.course_id}\n${known ? m.topic_id : ''}`;
    const list = materialsByTopic.get(topicKey) || [];
    list.push({
      ...omit(m, 'course_id', 'topic_id'),
      description: m.description || '',
      due_date: m.due_date ?? null,
      source_url: m.source_url ?? null,
      local_path: m.local_path ?? null,
      attachments: attachmentsByMaterial.get(m.id) || m.attachments || []
    });
    materialsByTopic.set(topicKey, list);
  }

  const topicsByCourse = new Map(courses.map((c) => [c.id, []]));
  for (const t of [...topics].sort((x, y) => (x.position || 0) - (y.position || 0))) {
    topicsByCourse.get(t.course_id)?.push({
      ...omit(t, 'course_id', 'position'),
      materials: materialsByTopic.get(`${t.course_id}\n${t.id}`) || []
    });
  }
  // Items without a topic get a bucket of their own at the end.
  for (const c of courses) {
    const loose = materialsByTopic.get(`${c.id}\n`);
    if (loose) topicsByCourse.get(c.id).push({ id: `${c.id}:uncategorized`, title: 'Uncategorized', synthetic: true, materials: loose });
  }

  return {
    generated_at: generatedAt || new Date().toISOString(),
    courses: [...courses]
      .sort((x, y) => compare(String(x.name).toLowerCase(), String(y.name).toLowerCase()) || compare(String(x.id), String(y.id)))
      .map((c) => ({
        ...c,
        teacher: c.teacher || '',
        url: c.url || '',
        created_at: c.created_at ?? null,
        section: c.section || '',
        description: c.description || '',
        room: c.room || '',
        topics: topicsByCourse.get(c.id)
      }))
  };
}

/** Wrap a graph in a versioned archive envelope. */
export function makeArchive(graph, meta = {}) {
  const counts = countGraph(graph);
  return {
    ...(meta.report ? { report: meta.report } : {}),
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    meta: {
      app: meta.app || 'Classroom Archiver',
      appVersion: meta.appVersion || '',
      generatedAt: meta.generatedAt || graph.generated_at || new Date().toISOString(),
      source: meta.source || 'unknown',
      account: meta.account || null,
      title: meta.title || defaultTitle(graph),
      counts
    },
    graph
  };
}

/** From a finished scrape to a complete archive: graph, report and envelope. */
export function assembleArchive({ entities, lists, google }, meta = {}) {
  const graph = buildGraph(entities, meta.generatedAt);
  return makeArchive(graph, { ...meta, report: buildReport(graph, { lists, google }) });
}

function defaultTitle(graph) {
  const n = graph?.courses?.length || 0;
  if (n === 0) return 'Empty archive';
  if (n === 1) return graph.courses[0].name;
  return `${n} courses`;
}

/**
 * Accept anything that plausibly represents an archive and return a canonical
 * envelope. Handles: full envelopes, a bare graph (Node master_index.json),
 * or flat `{courses,topics,materials,attachments}` entities.
 */
export function normalizeArchive(input, meta = {}) {
  if (!input || typeof input !== 'object') throw new Error('Not a valid archive file.');

  if (input.format === ARCHIVE_FORMAT && input.graph) {
    const { report, ...rest } = input;
    const graph = sanitizeGraph(input.graph);
    return { ...sanitizeReport(report), ...rest, graph, meta: { ...input.meta, counts: countGraph(graph) } };
  }
  if (Array.isArray(input.courses) && input.courses.some((c) => Array.isArray(c?.topics))) {
    // A bare graph (already nested) — e.g. the Node engine's master_index.json.
    const graph = sanitizeGraph(input);
    return makeArchive(graph, { source: meta.source || 'master_index.json', ...meta });
  }
  if (Array.isArray(input.courses)) {
    // Flat entities from a scrape.
    const graph = sanitizeGraph(buildGraph({ courses: list(input.courses), topics: list(input.topics), materials: list(input.materials), attachments: list(input.attachments) }, input.generated_at));
    return makeArchive(graph, meta);
  }
  throw new Error('Unrecognized archive shape. Expected a Classroom Archiver export or master_index.json.');
}

const withDefaults = (object, defaults) => {
  const out = { ...object };
  for (const [key, value] of Object.entries(defaults)) if (out[key] == null) out[key] = value;
  return out;
};

/** Without control characters, which could start a new line in the lists that go with an archive. */
export const plainText = (text) => (typeof text === 'object' ? '' : String(text)).replace(/[\x00-\x1f\x7f]/g, ' ');

/** Paths stay inside files/, whoever made the archive. */
function safePath(path) {
  if (path == null) return null;
  const parts = plainText(path).split(/[\\/]+/).filter((p) => p && p !== '.' && p !== '..');
  return parts.length ? parts.join('/') : null;
}

const TEXT_FIELDS = ['id', 'name', 'title', 'teacher', 'section', 'description', 'room', 'type', 'filename', 'mime_type', 'provider', 'status',
  'source_url', 'download_url', 'url', 'created_at', 'due_date', 'reason', 'skipped_reason', 'help', 'folder_path', 'label'];

/** The viewer treats these as text; a broken or hostile file may hold anything. */
function textual(object) {
  const out = { ...object };
  for (const key of TEXT_FIELDS) {
    if (out[key] != null && typeof out[key] !== 'string') out[key] = typeof out[key] === 'object' ? JSON.stringify(out[key]) : String(out[key]);
  }
  if (out.bytes != null && typeof out.bytes === 'object') out.bytes = null;
  return out;
}

const list = (value) => (Array.isArray(value) ? value.filter((v) => v && typeof v === 'object') : []);

/** The report as written, or nothing if it is not one. */
function sanitizeReport(report) {
  const whole = report && typeof report === 'object' && Array.isArray(report.lists) && report.in_archive && typeof report.in_archive === 'object';
  return whole ? { report: { ...report, lists: list(report.lists), google_limits: Array.isArray(report.google_limits) ? report.google_limits : [] } } : {};
}

/**
 * Defensive: guarantee the fields the viewer reads. Only gaps are filled;
 * whatever a sound file holds comes back exactly as it was written.
 */
export function sanitizeGraph(graph) {
  return {
    ...graph,
    generated_at: graph.generated_at || new Date().toISOString(),
    courses: list(graph.courses).map((c) => ({
      ...withDefaults(textual(c), {
        name: c.id || 'Untitled course', teacher: '', url: '', created_at: null, section: '', description: '', room: ''
      }),
      topics: list(c.topics).map((t) => ({
        ...withDefaults(textual(t), { title: 'Untitled topic' }),
        materials: list(t.materials).map((m) => ({
          ...withDefaults(textual(m), {
            title: 'Untitled', description: '', type: 'material', due_date: null, source_url: null, local_path: null
          }),
          ...(m.choices != null ? { choices: Array.isArray(m.choices) ? m.choices.map((c) => (typeof c === 'object' ? JSON.stringify(c) : String(c))) : [] } : {}),
          ...(m.submissions != null ? { submissions: list(m.submissions) } : {}),
          attachments: list(m.attachments).map((a) => ({
            ...withDefaults({ ...textual(a), ...(a.local_path != null ? { local_path: safePath(a.local_path) } : {}) }, {
              filename: 'attachment', local_path: null, mime_type: '', provider: 'link', file_id: null,
              source_url: a.url ?? null, download_url: null, status: 'pending', bytes: null, skipped_reason: null
            }),
            downloaded_files: list(a.downloaded_files).map((f) => (f.local_path != null ? { ...textual(f), local_path: safePath(f.local_path) } : textual(f)))
          }))
        }))
      }))
    }))
  };
}

export function countGraph(graph) {
  let topics = 0;
  let materials = 0;
  let attachments = 0;
  let files = 0;
  let bytes = 0;
  for (const c of graph.courses || []) {
    for (const t of c.topics || []) {
      topics += 1;
      for (const m of t.materials || []) {
        materials += 1;
        for (const a of m.attachments || []) {
          attachments += 1;
          files += (a.downloaded_files || []).filter((f) => f.label !== 'shortcut').length || (a.local_path ? 1 : 0);
          bytes += Number(a.bytes) || 0;
        }
      }
    }
  }
  return { courses: (graph.courses || []).length, topics, materials, attachments, files, bytes };
}

/** Flatten every attachment with its course/topic/material context (for search & lists). */
export function flattenAttachments(graph) {
  const rows = [];
  for (const c of graph.courses || []) {
    for (const t of c.topics || []) {
      for (const m of t.materials || []) {
        for (const a of m.attachments || []) {
          rows.push({
            ...a,
            course_id: c.id,
            course_name: c.name,
            topic_id: t.id,
            topic_title: t.title,
            material_id: m.id,
            material_title: m.title,
            material_type: m.type
          });
        }
      }
    }
  }
  return rows;
}

// ---- Share-link codec (small metadata-only archives embedded in a URL) ----

export async function encodeSharePayload(archive) {
  const slim = makeShareable(archive);
  try {
    const compressed = await compressString(JSON.stringify(slim));
    return 'z:' + bytesToBase64Url(compressed);
  } catch {
    return encodeBase64Url(JSON.stringify(slim));
  }
}

/** Far more than any link this app makes holds. */
const MOST_SHARED = 4 * 1024 * 1024;
const MOST_THINGS = 20_000;

const CUT_LINK = 'This share link is not whole. It was probably cut short on its way, as some chats do with long links. Ask for the link again, or for the .zip.';

const HUGE_LINK = 'This share link was not opened, because it would unpack to an enormous size. This app never makes such links.';

export async function decodeSharePayload(encoded) {
  // A chat may break the line inside a link, or take the full stop or bracket after it along.
  const [, packed, body = ''] = /^(z:)?([\w-]*)/.exec(String(encoded).replace(/\s+/g, '').replace(/^z%3a/i, 'z:'));
  let obj;
  try {
    obj = JSON.parse(packed ? await decompressString(base64UrlToBytes(body), MOST_SHARED) : decodeBase64Url(body));
  } catch (err) {
    throw new Error(err.trap ? HUGE_LINK : CUT_LINK);
  }
  const archive = normalizeArchive(obj, { source: 'share-link' });
  const { courses, topics, materials, attachments } = countGraph(archive.graph);
  if (courses + topics + materials + attachments > MOST_THINGS) throw new Error(HUGE_LINK);
  return archive;
}

const markedOwn = (a) => a.is_submission || String(a.filename).startsWith('[My Submission]');
// Version 1 and the local engine saved handed-in files under their Drive name,
// with nothing to tell them from the teacher's. Since version 2 every attachment keeps its title
// in Classroom beside the file name, and handed-in ones are marked.
const unmarked = (a, item) => !('title' in a) && a.provider === 'drive' && !['material', 'announcement'].includes(item.type);
const isOwnWork = (a, item) => markedOwn(a) || unmarked(a, item);

export const hasUnmarkedWork = (graph) =>
  graph.courses.some((c) => c.topics.some((t) => t.materials.some((m) => m.attachments.some((a) => !markedOwn(a) && unmarked(a, m)))));

// Everything that may be shared, by name. A field that is added to archives later stays out until it is added here too.
const SHARED = {
  course: ['id', 'name', 'url', 'teacher', 'created_at', 'section', 'description', 'room'],
  topic: ['id', 'title', 'synthetic'],
  item: ['id', 'title', 'description', 'type', 'due_date', 'source_url', 'url', 'alternateLink', 'created_at', 'updated_at', 'state', 'max_points', 'choices'],
  attachment: ['id', 'parent_id', 'folder_path', 'filename', 'title', 'mime_type', 'provider', 'file_id', 'source_url', 'download_url', 'status', 'bytes', 'skipped_reason'],
  saved: ['local_path', 'sha256', 'modified_at', 'google_type', 'code', 'reason', 'help', 'retryable'],
  file: ['label', 'filename', 'mime_type', 'local_path', 'bytes', 'sha256'],
  list: ['list', 'course', 'course_id', 'state', 'count', 'code', 'reason'],
  meta: ['app', 'appVersion', 'generatedAt', 'source', 'title']
};

/**
 * Without the person's own work, and without files that the text only links to: attaching a file
 * shows it to the class, writing its address does not. The address itself is still in the text.
 */
function attachedForAll(item) {
  const left = new Set();
  return item.attachments.filter((a) => {
    if (!a.from_text && !left.has(a.parent_id)) return !isOwnWork(a, item);
    left.add(a.id); // What is inside a folder comes after it.
    return false;
  });
}

/** Google can write into a link which account opened it: its address, or its number. */
const WHO = ['authuser', 'ouid'];

function sharedLinks(object) {
  for (const key of ['url', 'source_url', 'download_url', 'alternateLink', 'filename', 'title']) {
    const url = object[key] && parseUrl(object[key]);
    if (!url || !WHO.some((name) => url.searchParams.has(name))) continue;
    WHO.forEach((name) => url.searchParams.delete(name));
    object[key] = url.toString();
  }
  return object;
}

/** What a teacher gave to some students only, such as a personal note. */
const forSomeOnly = (item) => item.for_some === true || item.raw?.assigneeMode === 'INDIVIDUAL_STUDENTS';

/** Archives of the first version, of the local engine, and ones whose index was rescued do not say who an item was for. */
export const hasUnknownAudience = (archive) => !archive.meta?.shared &&
  archive.graph.courses.some((c) => c.topics.some((t) => t.materials.some((m) => !m.synthetic && !m.raw && m.for_some == null)));

function sharedRubric(rubric) {
  const criteria = list(rubric?.criteria).map((c) => ({ ...pick(c, ['title', 'description']), levels: list(c.levels).map((l) => pick(l, ['title', 'description', 'points'])) }));
  return criteria.length ? { rubric: { criteria } } : {};
}

function sharedAttachment(a, keepFiles) {
  const shared = sharedLinks(pick(a, keepFiles ? [...SHARED.attachment, ...SHARED.saved] : SHARED.attachment));
  if (keepFiles) return { ...shared, downloaded_files: a.downloaded_files.map((f) => pick(f, SHARED.file)) };
  return { ...shared, local_path: null, status: ['complete', 'partial'].includes(a.status) ? 'reference' : a.status, downloaded_files: [] };
}

/**
 * The class material without anything about the person who saved it: no grades,
 * answers, own files, drafts, account, or Google's raw answers.
 *
 * For a share link the saved files are left out too, since receivers cannot
 * read them. `keepFiles` keeps them, for a .zip made to be shared.
 */
export function makeShareable(archive, { keepFiles = false } = {}) {
  const whole = sanitizeGraph(archive.graph);
  const graph = {
    generated_at: whole.generated_at,
    courses: whole.courses.map((c) => ({
      ...sharedLinks(pick(c, SHARED.course)),
      topics: c.topics.map((t) => ({
        ...pick(t, SHARED.topic),
        hadItems: t.materials.length > 0,
        materials: t.materials.filter((m) => !m.synthetic && m.state !== 'DRAFT' && !forSomeOnly(m)).map((m) => ({
          ...sharedLinks(pick(m, SHARED.item)),
          ...sharedRubric(m.rubric),
          local_path: null,
          attachments: attachedForAll(m).map((a) => sharedAttachment(a, keepFiles))
        }))
        // The name of a topic can say as much as the items in it that were left out.
      })).filter((t) => t.materials.length || !(t.synthetic || t.hadItems)).map((t) => omit(t, 'hadItems'))
    }))
  };
  // Receivers should know when Google did not give the whole class.
  const lists = (archive.report?.lists || [])
    .filter((l) => ['failed', 'partial'].includes(l.state) && l.course_id && l.list !== 'Submissions')
    .map((l) => pick(l, SHARED.list));
  return {
    ...(keepFiles || lists.length ? { report: buildReport(graph, { lists }) } : {}),
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    meta: { ...pick(archive.meta || {}, SHARED.meta), account: null, shared: true, counts: countGraph(graph) },
    graph
  };
}
