/**
 * Orchestrates a full in-browser scrape:
 *   1. discover courses (optionally only the chosen ones),
 *   2. read topics / coursework / submissions / materials / announcements,
 *   3. normalize into the shared data model,
 *   4. download the attached files,
 *   5. lay the files out and account for every single item.
 *
 * Returns { entities, files, lists, google, cache }:
 *   entities  flat model consumed by archive/format.buildGraph
 *   files     Map(path → { blob, mimeType })
 *   lists     one record per list read from Google, complete or not
 *   google    counts taken from Google's raw answers
 *   cache     pass it back in to redo only what failed
 */
import {
  listCourses, listTeachers, listTopics, listCourseWork, listCourseWorkMaterials,
  listAnnouncements, listMySubmissions, listRubrics, getMe, readList
} from './classroomApi.js';
import { fetchDriveItem, joinTries, withExtension } from './driveApi.js';
import { isAbort, abortError, sleep, stallWatch, readBlob } from './googleFetch.js';
import { REASONS } from './reasons.js';
import { layOutFiles } from './layout.js';
import {
  normalizeCourse, normalizeTopic, normalizeCourseWork, normalizeCourseWorkMaterial, normalizeAnnouncement
} from './normalize.js';
import { fingerprint } from '../util/checksum.js';
import { isPrivateHost, parseUrl, safeUrl } from '../util/links.js';
import { config as defaultConfig } from '../../config.js';

const noop = () => {};
const CONCURRENCY = 4;

/** Everything already read successfully, so a second run repeats only what failed. */
export function createCache() {
  // `best` keeps the fullest answer to something that never came whole, so a worse retry loses nothing.
  return { lists: new Map(), items: new Map(), known: new Map(), best: new Map() };
}

export async function scrapeClassroom({
  session,
  config = defaultConfig,
  courseFilterIds = null,
  includeDrive = true,
  onProgress = noop,
  signal,
  cache = createCache()
} = {}) {
  const warn = (message) => onProgress({ phase: 'warn', message });
  onProgress({ phase: 'discover', message: 'Finding your courses…' });

  const lists = [];
  const { outcome: discovered } = await readOnce(cache, 'Courses', () => listCourses(session, config.courseStates, { signal }), signal, { anew: true });
  if (discovered.state === 'failed') throw new Error(`Could not read your list of courses. ${discovered.reason} ${discovered.help}`);
  if (discovered.state === 'partial') {
    const { items, received, ...record } = discovered;
    void received;
    lists.push({ list: 'Courses', course: 'All courses', course_id: null, ...record });
    warn(`Only ${items.length} courses could be read. ${record.reason}`);
  }

  let courses = discovered.items;
  if (courseFilterIds && courseFilterIds.length > 0) {
    const wanted = new Set(courseFilterIds);
    courses = courses.filter((c) => wanted.has(c.id));
    const found = new Set(courses.map((c) => c.id));
    if (!courses.length) warn('None of the chosen classes is in this account, so nothing will be archived.');
    for (const id of wanted) {
      if (!found.has(id)) {
        lists.push({ list: 'Class', course: id, course_id: id, state: 'failed', count: 0, ...REASONS.no_course });
        warn(`Course ${id} was not found in your account.`);
      }
    }
  }

  const entities = { courses: [], topics: [], materials: [], attachments: [] };
  const google = { courses: courses.length, topics: 0, items: 0, attachments: 0 };
  // Tells a teacher from a student: a teacher also has drafts.
  let me = session.userId || null;
  if (!me && courses.length) {
    const { items, received, ...record } = (await readOnce(cache, 'Me', async () => [await getMe(session, { signal })], signal)).outcome;
    void received;
    me = items[0]?.id || null;
    if (!me) {
      lists.push({ list: 'Your role, and so any drafts you wrote as a teacher,', course: 'All courses', course_id: null, ...record });
      warn(`Google did not say who you are, so drafts of classes you teach may be missing. ${record.reason}`);
    }
  }

  for (let i = 0; i < courses.length; i += 1) {
    const course = courses[i];
    onProgress({ phase: 'crawl', message: `Reading “${course.name || course.id}”`, current: i + 1, total: courses.length });
    await readCourse({ session, course, me, signal, cache, entities, google, lists, warn });
  }

  uniqueIds(entities.attachments);
  onProgress({
    phase: 'crawled',
    message: `Found ${entities.courses.length} courses, ${entities.materials.length} items, ${entities.attachments.length} attachments.`
  });

  const results = new Map();
  if (entities.attachments.length) {
    await fetchAttachments({ session, entities, results, includeDrive, cache, onProgress, signal });
  }
  const files = layOutFiles(entities, results);
  return { entities, files, lists, google, cache };
}

/**
 * Reads a list, unless an earlier try read it whole. Tries that got only a part
 * add up. `anew` reads it all the same, and says when that fails. `asked` is what
 * the answer depends on: a teacher is shown more, and rubrics go by assignment.
 */
async function readOnce(cache, key, fn, signal, { anew = false, asked = '' } = {}) {
  const whole = `${key}/${asked}`;
  if (!anew && cache.lists.has(whole)) return { outcome: cache.lists.get(whole), again: true };
  let outcome = await readList(fn, signal);
  // Google may keep rubrics to teachers. That is its answer, not a failure of ours.
  if (outcome.code === 'rubrics_refused') outcome.state = 'not_asked';
  if (outcome.code === 'rubrics_some') outcome.state = 'partial';
  const earlier = cache.best.get(key);
  if (earlier && outcome.state !== 'complete' && !(anew && outcome.state === 'failed')) outcome = joinLists(earlier, outcome);
  if (['complete', 'partial'].includes(outcome.state)) cache.best.set(key, outcome);
  if (outcome.state === 'complete') cache.lists.set(whole, outcome);
  return { outcome, again: false };
}

const idOf = (entry) => entry.id ?? entry.topicId ?? entry.userId ?? `${entry.courseWorkId}/${entry.rubric?.id}`;

/** Everything two tries at a list got, each entry in its newer version. What the newer try missed may hold something new, so it is not whole. */
function joinLists(earlier, now) {
  const newer = new Map(now.items.map((entry) => [idOf(entry), entry]));
  const old = new Set(earlier.items.map(idOf));
  const more = now.items.filter((entry) => !old.has(idOf(entry)));
  const items = [...earlier.items.map((entry) => newer.get(idOf(entry)) || entry), ...more];
  if (items.length === now.items.length) return now;
  return { ...now, state: 'partial', items, count: items.length, received: items.length };
}

async function readCourse({ session, course, me, signal, cache, entities, google, lists, warn }) {
  let teaching = false;
  const read = async (list, fn, asked = '') => {
    const key = `${course.id}/${list}`;
    const { outcome, again } = await readOnce(cache, key, fn, signal, { asked: `${teaching ? 'teacher' : 'student'} ${asked}` });
    if (!again && !['complete', 'not_asked'].includes(outcome.state)) {
      warn(`${list} in “${course.name || course.id}”: ${outcome.state === 'failed' ? 'could not be read' : `only ${outcome.count} could be read`}. ${outcome.reason}`);
    }
    const { items, received, ...record } = outcome;
    if (list === 'Topics') google.topics += received;
    if (['Assignments and questions', 'Materials', 'Announcements'].includes(list)) google.items += received;
    lists.push({ list, course: course.name || course.id, course_id: course.id, ...record });
    return Object.assign([...items], { state: record.state });
  };

  const teachers = await read('Teachers', () => listTeachers(session, course.id, { signal }));
  teaching = Boolean(me) && (course.ownerId === me || teachers.some((t) => t.userId === me));
  const topics = await read('Topics', () => listTopics(session, course.id, { signal }));
  const work = await read('Assignments and questions', () => listCourseWork(session, course.id, { signal, teaching }));
  const materials = await read('Materials', () => listCourseWorkMaterials(session, course.id, { signal, teaching }));
  const announcements = await read('Announcements', () => listAnnouncements(session, course.id, { signal, teaching }));
  let submissions = [];
  if (teaching) {
    lists.push({
      list: 'Submissions', course: course.name || course.id, course_id: course.id, state: 'not_asked', count: 0,
      reason: 'You teach this course. What students handed in is theirs and is not part of this archive.', help: ''
    });
  } else {
    submissions = await read('Submissions', () => listMySubmissions(session, course.id, { signal }));
  }

  const graded = work.filter((item) => !item.workType || item.workType === 'ASSIGNMENT').map((item) => item.id);
  const rubrics = new Map();
  if (graded.length) {
    const found = await read('Rubrics', () => listRubrics(session, course.id, graded, { signal }), graded.join());
    for (const { courseWorkId, rubric } of found) rubrics.set(courseWorkId, rubric);
  }

  entities.courses.push(normalizeCourse(course, teachers));
  topics.forEach((topic, idx) => entities.topics.push(normalizeTopic(course.id, topic, idx)));

  const mine = new Map();
  for (const sub of submissions) mine.set(sub.courseWorkId, [...(mine.get(sub.courseWorkId) || []), sub]);
  const items = [
    ...work.map((item) => normalizeCourseWork(course.id, item, mine.get(item.id), rubrics.get(item.id))),
    ...materials.map((item) => normalizeCourseWorkMaterial(course.id, item)),
    ...announcements.map((item) => normalizeAnnouncement(course.id, item))
  ];
  // Work handed in for an assignment that is gone, or that could not be read.
  const known = new Set(work.map((item) => item.id));
  const orphanTitle = work.state === 'complete' ? 'My work on an assignment that is no longer available' : 'My work on an assignment that could not be read';
  for (const [id, subs] of mine) {
    if (known.has(id)) continue;
    const orphan = normalizeCourseWork(course.id, { id, title: orphanTitle }, subs);
    items.push({ ...orphan, synthetic: true, raw: null });
  }

  // A topic that Google mentions but did not list keeps its items together.
  const listed = new Set(topics.map((t) => t.topicId || t.id));
  let position = topics.length;
  items.sort(newestFirst);
  for (const item of items) {
    if (!item.topic_id || listed.has(item.topic_id)) continue;
    listed.add(item.topic_id);
    entities.topics.push({
      ...normalizeTopic(course.id, { topicId: item.topic_id, name: 'Topic name not available' }, position), synthetic: true, raw: null
    });
    position += 1;
  }

  for (const item of items) {
    entities.materials.push(item);
    for (const attachment of item.attachments) entities.attachments.push(attachment);
  }

  for (const raw of [...work, ...materials, ...announcements]) google.attachments += raw.materials?.length || 0;
  for (const sub of submissions) google.attachments += sub.assignmentSubmission?.attachments?.length || 0;
}

/** Newest first, as Classroom shows them; the id settles ties so the order never varies. */
function newestFirst(a, b) {
  const time = (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0);
  return time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** The same file attached twice to one item must stay two attachments. */
function uniqueIds(attachments) {
  const seen = new Set();
  for (const a of attachments) {
    const base = a.id;
    for (let n = 2; seen.has(a.id); n += 1) a.id = `${base}#${n}`;
    seen.add(a.id);
  }
}

async function fetchAttachments({ session, entities, results, includeDrive, cache, onProgress, signal }) {
  const queue = [...entities.attachments];
  const itemsById = new Map(entities.materials.map((m) => [m.id, m]));
  let total = queue.length;
  let done = 0;
  let failed = 0;
  let active = 0;
  onProgress({ phase: 'download', message: `Saving ${total} attachments…`, current: 0, total });

  const one = async (attachment) => {
    if (!includeDrive) return { state: 'not_asked', files: [], ...REASONS.not_asked };
    const key = JSON.stringify(attachment.provider === 'drive' && attachment.file_id
      ? ['drive', attachment.file_id, attachment.resource_key]
      : [attachment.provider, attachment.source_url, attachment.title]);
    // The same file is often attached in several places. Fetch it once.
    if (!cache.items.has(key)) {
      const promise = fetchOne(session, attachment, cache.known.get(attachment.file_id), signal).then((result) => {
        const joined = joinTries(cache.best.get(key), result);
        if (joined.state === 'partial') cache.best.set(key, joined);
        return joined;
      });
      cache.items.set(key, promise);
      // Forget it if another try could end differently.
      promise.then((r) => { if (['failed', 'partial'].includes(r.state) || r.retryable) cache.retry?.add(key); }, () => cache.items.delete(key));
    }
    return cache.items.get(key);
  };

  cache.retry = new Set();
  let stop = null;
  const worker = async () => {
    while (!stop && (queue.length || active)) {
      if (!queue.length) { await sleep(5); continue; } // A folder being read may still add files.
      const attachment = queue.shift();
      active += 1;
      try {
        if (signal?.aborted) throw abortError();
        const result = await one(attachment);
        results.set(attachment.id, result);
        if (result.children) {
          const children = expandFolder(attachment, result, itemsById.get(attachment.material_id), entities);
          queue.push(...children);
          total += children.length;
        }
        if (result.state === 'failed') {
          failed += 1;
          onProgress({ phase: 'warn', message: `Not saved: ${attachment.filename}. ${result.reason}` });
        }
      } catch (err) {
        stop = err;
      } finally {
        active -= 1;
        done += 1;
        onProgress({ phase: 'download', message: `Went through ${done} of ${total}${failed ? `, ${failed} not saved` : ''}`, current: done, total });
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  for (const key of cache.retry) cache.items.delete(key);
  if (stop) throw stop;
  onProgress({
    phase: 'downloaded',
    message: `Went through all ${total} attachments${failed ? `; ${failed} could not be saved` : ''}.`,
    current: total,
    total
  });
}

/** Adds a folder's files right after the folder itself, in name order. */
function expandFolder(folder, result, material, entities) {
  // A shortcut can point back at a folder we came from; following it would never end.
  if (folder.ancestors?.includes(result.resolved_id)) return [];
  const ancestors = [...(folder.ancestors || []), result.resolved_id];
  const path = [folder.folder_path, result.name || folder.title].filter(Boolean).join(' - ');
  const children = result.children.map((child) => ({
    id: `${folder.id}/${child.id}`,
    material_id: folder.material_id,
    parent_id: folder.id,
    folder_path: path,
    ancestors,
    filename: child.name,
    title: child.name,
    mime_type: child.mimeType || '',
    local_path: null,
    download_url: null,
    source_url: child.webViewLink || null,
    provider: 'drive',
    file_id: child.id,
    ...(child.resourceKey ? { resource_key: child.resourceKey } : {}),
    ...(folder.is_submission ? { is_submission: true } : {}),
    raw: child
  }));
  material.attachments.splice(material.attachments.indexOf(folder) + 1, 0, ...children);
  entities.attachments.splice(entities.attachments.indexOf(folder) + 1, 0, ...children);
  return children;
}

const LINK_REASONS = { youtube: 'video', form: 'form', gem: 'online_only', notebook: 'online_only', link: 'web_page', unknown: 'unknown_kind' };

async function fetchOne(session, attachment, known, signal) {
  if (attachment.provider === 'drive') {
    if (!attachment.file_id) return { state: 'failed', files: [], ...REASONS.no_access };
    return fetchDriveItem(session, { fileId: attachment.file_id, resourceKey: attachment.resource_key, known }, { signal });
  }
  const url = attachment.source_url;
  if (attachment.provider === 'link') {
    const direct = await tryDirectFile(url, attachment, signal);
    if (direct.file) return { state: 'saved', files: [direct.file] };
    if (direct.code) return { state: 'partial', files: [await shortcut(url, attachment.title || 'link')], ...REASONS[direct.code] };
  }
  const why = REASONS[LINK_REASONS[attachment.provider] || 'unknown_kind'];
  if (!url) return { state: 'failed', files: [], ...why };
  // Only a web address: a double click must not open a folder on somebody's server.
  const files = safeUrl(url) ? [await shortcut(url, attachment.title || attachment.provider)] : [];
  return { state: 'link_only', files, ...why };
}

/** A linked site could send without end. Files that Google keeps have no such limit. */
export const LINKED_FILE = { bytes: 2 * 1024 ** 3, minutes: 120 };

const FILE_LINK = /\.(pdf|docx?|pptx?|xlsx?|odt|ods|odp|rtf|csv|txt|epub|zip|rar|7z|png|jpe?g|gif|webp|svg|mp3|m4a|wav|mp4|mov|webm)$/i;

/** The last part of an address, readable, or '' for one that is not written properly. */
function nameFromUrl(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop());
  } catch {
    return '';
  }
}

/**
 * Links that point straight at a file (not a web page) are saved when the site
 * allows it. Returns { file }, or { code } when a file is there but could not
 * be read, or {} when it is an ordinary page.
 */
async function tryDirectFile(url, attachment, signal) {
  // Anyone in the class can post a link, also one to a device in the home of whoever makes the archive.
  if (!safeUrl(url) || isPrivateHost(parseUrl(url).hostname)) return {};
  const isFile = FILE_LINK.test(nameFromUrl(url));
  for (let attempt = 0; ; attempt += 1) {
    const watch = stallWatch(signal, 30_000);
    let started = false;
    let busy = false;
    let endless = false;
    const enough = () => { endless = true; watch.stop(); };
    const clock = setTimeout(enough, LINKED_FILE.minutes * 60_000);
    try {
      const res = await fetch(url, { signal: watch.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
      const mimeType = (res.headers.get('content-type') || '').split(';')[0].trim();
      busy = res.status === 429 || res.status >= 500;
      if (res.ok && mimeType && !/html/i.test(mimeType)) {
        started = true;
        const blob = await readBlob(res, { parts: [], size: 0 }, watch, (bytes) => { if (bytes > LINKED_FILE.bytes) enough(); });
        const { size, sha256, crc32 } = await fingerprint(blob);
        const name = withExtension(attachment.title || nameFromUrl(url) || 'file', mimeType);
        return { file: { label: 'original', name, mimeType, blob, bytes: size, sha256, crc32 } };
      }
      // A page, a login screen or an error is not the file the teacher linked to.
      await res.body?.cancel();
    } catch (err) {
      if (isAbort(err, signal)) throw abortError();
      busy = started || watch.stalled; // Otherwise the site does not let another page read it.
    } finally {
      clearTimeout(clock);
      watch.done();
    }
    if (endless) return { code: 'linked_file_endless' };
    if (busy && attempt < 2) {
      await sleep(1000 * 2 ** attempt, signal);
      continue;
    }
    if (!isFile && !started) return {};
    return { code: busy ? 'linked_file_busy' : 'linked_file' };
  }
}

/** A double-clickable .url file, so the unpacked folder keeps every link too. */
async function shortcut(url, title) {
  const blob = new Blob([`[InternetShortcut]\r\nURL=${String(url).replace(/[\r\n]/g, '')}\r\n`], { type: 'text/plain' });
  const { size, sha256, crc32 } = await fingerprint(blob);
  return { label: 'shortcut', name: `${title}.url`, mimeType: 'text/plain', blob, bytes: size, sha256, crc32 };
}

/** Lets a new run reuse the files of an archive the person opened, instead of downloading them again. */
export async function cacheFromArchive(loaded) {
  const cache = createCache();
  for (const course of loaded.graph.courses) {
    for (const topic of course.topics) {
      for (const item of topic.materials) {
        for (const a of item.attachments) {
          if (a.provider !== 'drive' || !a.file_id || !['complete', 'partial'].includes(a.status) || !a.modified_at) continue;
          const files = [];
          for (const f of a.downloaded_files) {
            const blob = loaded.fileBlob(f.local_path);
            if (!blob || !f.sha256) break;
            const sum = await fingerprint(blob);
            if (sum.sha256 !== f.sha256) break;
            files.push({ label: f.label, name: f.filename, mimeType: f.mime_type, blob, bytes: sum.size, sha256: sum.sha256, crc32: sum.crc32 });
          }
          if (files.length && files.length === a.downloaded_files.length) {
            const state = a.status === 'complete' ? 'saved' : 'partial';
            cache.known.set(a.file_id, { state, files, name: a.title, google_type: a.google_type, modified_at: a.modified_at, link: a.source_url });
          }
        }
      }
    }
  }
  return cache;
}
