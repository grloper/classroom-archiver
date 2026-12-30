/**
 * Google Classroom REST client (browser).
 *
 * A list that could not be read is never reported as an empty list:
 * `readList` always says whether it is complete, partly read or failed, how
 * many entries arrived, and why it stopped.
 */
import { googleFetch, isAbort, sleep } from './googleFetch.js';
import { explain } from './reasons.js';

const BASE = 'https://classroom.googleapis.com/v1';

function buildUrl(path, params = {}) {
  const url = new URL(BASE + path);
  for (const [key, value] of Object.entries(params)) {
    if (value == null) continue;
    if (Array.isArray(value)) value.forEach((v) => url.searchParams.append(key, v));
    else url.searchParams.set(key, value);
  }
  return url.toString();
}

// Assignments carry a topicId too, so each list names its own identifier.
const ID_FIELD = { topic: 'topicId', teachers: 'userId' };

/**
 * Fetch every page and concatenate `key`. An entry that moves between pages
 * while we read is kept once, in its newest version. If a page fails for good, the error carries what
 * did arrive as `partialItems`.
 */
async function listAll(session, path, key, params = {}, { delayMs = 120, signal } = {}) {
  const wait = session.sleep || sleep;
  const items = new Map();
  // Counted by whatever identifier the entry itself has, apart from the merge
  // above, so that the report compares two independent numbers.
  const received = new Set();
  const seenTokens = new Set();
  const result = () => Object.assign([...items.values()], { received: received.size });
  let restarted = false;
  let pageToken;
  for (;;) {
    if (delayMs) await wait(delayMs, signal);
    let data;
    try {
      data = await googleFetch(session, buildUrl(path, { ...params, pageToken, pageSize: 100 }), { signal });
      if (pageToken && seenTokens.has(pageToken)) throw new Error('Google kept returning the same page.');
    } catch (err) {
      if (pageToken && err.status === 400 && !restarted) { // The page token expired: read the list again.
        restarted = true;
        seenTokens.clear();
        pageToken = undefined;
        continue;
      }
      err.partialItems = result();
      throw err;
    }
    for (const item of data?.[key] || []) {
      const id = item[ID_FIELD[key] || 'id'] ?? JSON.stringify(item);
      if (!items.has(id) || (item.updateTime || '') > (items.get(id).updateTime || '')) items.set(id, item);
      received.add(item.id ?? item.topicId ?? item.userId ?? JSON.stringify(item));
    }
    if (pageToken) seenTokens.add(pageToken);
    pageToken = data?.nextPageToken;
    if (!pageToken) break;
  }
  return result();
}

/** Run a list and describe the outcome. Only the user pressing Stop is thrown. */
export async function readList(fn, signal) {
  try {
    const items = await fn();
    return { items, state: 'complete', count: items.length, received: items.received ?? items.length };
  } catch (err) {
    if (isAbort(err, signal)) throw err;
    const items = err.partialItems || [];
    const why = explain(err);
    return { items, state: items.length ? 'partial' : 'failed', count: items.length, received: items.received ?? items.length, ...why };
  }
}

export function listCourses(session, courseStates, opts) {
  return listAll(session, '/courses', 'courses', { courseStates }, opts);
}

export function getMe(session, { signal } = {}) {
  return googleFetch(session, buildUrl('/userProfiles/me'), { signal });
}

export function listTeachers(session, courseId, opts) {
  return listAll(session, `/courses/${courseId}/teachers`, 'teachers', {}, opts);
}

export function listTopics(session, courseId, opts) {
  return listAll(session, `/courses/${courseId}/topics`, 'topic', {}, opts);
}

// Students may only ask for PUBLISHED; teachers also get their own drafts.
const states = (teaching) => (teaching ? ['PUBLISHED', 'DRAFT'] : ['PUBLISHED']);

export function listCourseWork(session, courseId, { teaching = false, ...opts } = {}) {
  return listAll(session, `/courses/${courseId}/courseWork`, 'courseWork', { courseWorkStates: states(teaching) }, opts);
}

export function listCourseWorkMaterials(session, courseId, { teaching = false, ...opts } = {}) {
  const params = { courseWorkMaterialStates: states(teaching) };
  return listAll(session, `/courses/${courseId}/courseWorkMaterials`, 'courseWorkMaterial', params, opts);
}

export function listAnnouncements(session, courseId, { teaching = false, ...opts } = {}) {
  return listAll(session, `/courses/${courseId}/announcements`, 'announcements', { announcementStates: states(teaching) }, opts);
}

/**
 * Rubrics of the given assignments, as [{ courseWorkId, rubric }]. Google has
 * no list for a whole course, so each assignment is asked for on its own. When
 * the first few are all refused, this account may not see rubrics here at all;
 * otherwise every assignment is asked, and the refused ones are counted.
 */
export async function listRubrics(session, courseId, courseWorkIds, { signal } = {}) {
  const found = new Map();
  const refused = [];
  let failure = null;
  const ask = async (id) => {
    try {
      found.set(id, await listAll(session, `/courses/${courseId}/courseWork/${id}/rubrics`, 'rubrics', {}, { delayMs: 0, signal }));
    } catch (err) {
      if (isAbort(err, signal)) throw err;
      if (err.status === 404) return; // The assignment was deleted meanwhile.
      if (['not_allowed', 'other'].includes(explain(err).code)) refused.push(id);
      else failure ||= err;
    }
  };
  const queue = [...courseWorkIds];
  for (let i = 0; i < 3 && queue.length && !failure && !found.size; i += 1) await ask(queue.shift());
  if (refused.length && !found.size && !failure) {
    throw Object.assign(new Error('Google refused every rubric.'), { code: 'rubrics_refused' });
  }
  const worker = async () => { while (queue.length && !failure) await ask(queue.shift()); };
  await Promise.all([worker(), worker(), worker(), worker()]);
  const items = courseWorkIds.flatMap((id) => (found.get(id) || []).map((rubric) => ({ courseWorkId: id, rubric })));
  if (!failure && refused.length) failure = Object.assign(new Error(`Refused for ${refused.length} assignments.`), { code: 'rubrics_some' });
  if (failure) throw Object.assign(failure, { partialItems: items });
  return items;
}

/** All of the signed-in student's submissions in a course, in one list ("-" means every coursework). */
export function listMySubmissions(session, courseId, opts) {
  return listAll(session, `/courses/${courseId}/courseWork/-/studentSubmissions`, 'studentSubmissions', { userId: 'me' }, opts);
}
