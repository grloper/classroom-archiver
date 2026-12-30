/**
 * Browser-safe port of the Node engine's `src/parsers/classroom.js`.
 *
 * It turns raw Google Classroom API responses into the same normalized
 * entities the Node engine writes to SQLite, so archives produced in the
 * browser and archives produced by the CLI share one data model and are
 * interchangeable in the viewer. The only difference is the ID hash function
 * (see util/hash.js) — IDs are opaque to the viewer, so this is safe.
 */
import { shortHash as hash } from '../util/hash.js';

export function formatDueDate(dueDate, dueTime) {
  if (!dueDate?.year || !dueDate?.month || !dueDate?.day) return null;
  const yyyy = String(dueDate.year).padStart(4, '0');
  const mm = String(dueDate.month).padStart(2, '0');
  const dd = String(dueDate.day).padStart(2, '0');
  if (!dueTime) return `${yyyy}-${mm}-${dd}`;
  const hour = String(dueTime.hours || 0).padStart(2, '0');
  const minute = String(dueTime.minutes || 0).padStart(2, '0');
  const second = String(dueTime.seconds || 0).padStart(2, '0');
  // Classroom gives due times in UTC; without the Z they would show hours off.
  return `${yyyy}-${mm}-${dd}T${hour}:${minute}:${second}Z`;
}

export function mapCourseWorkType(courseWork) {
  if (courseWork?.quizSettings) return 'quiz';
  if (['SHORT_ANSWER_QUESTION', 'MULTIPLE_CHOICE_QUESTION'].includes(courseWork?.workType)) return 'question';
  return 'assignment';
}

export function normalizeCourse(course, teachers = []) {
  const teacherNames = teachers
    .map((teacher) => teacher?.profile?.name?.fullName || teacher?.userId)
    .filter(Boolean);
  return {
    id: course.id,
    name: course.name || course.section || course.id,
    url: course.alternateLink || `https://classroom.google.com/c/${course.id}`,
    teacher: teacherNames.join(', ') || course.ownerId || '',
    created_at: course.creationTime || null,
    section: course.section || '',
    description: course.description || '',
    room: course.room || '',
    raw: teachers.length ? { ...course, teachers } : course
  };
}

export function normalizeTopic(courseId, topic, position = 0) {
  return {
    id: topic.topicId || topic.id || `${courseId}:topic:${hash(topic.name || position)}`,
    course_id: courseId,
    title: topic.name || 'Untitled topic',
    position,
    raw: topic
  };
}

const GOOGLE_FILE_HOST = /^(drive|drive\.usercontent|docs|sheets|slides|spreadsheets|script|jamboard|vids)\.google\.com$/;

function parseUrl(url) {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** Links copied out of Docs or Gmail go through google.com/url, which names the real address in `q`. */
function realAddress(url) {
  const u = typeof url === 'string' ? parseUrl(url) : null;
  if (!u || !/^www\.google\.com$/.test(u.hostname) || u.pathname !== '/url') return u;
  return parseUrl(u.searchParams.get('q') || u.searchParams.get('url')) || u;
}

/** Drive id inside a Google Drive/Docs link. Links to other sites never count, whatever they look like. */
export function extractDriveFileId(url) {
  const u = realAddress(url);
  if (!u || !GOOGLE_FILE_HOST.test(u.hostname)) return null;
  const inPath = u.pathname.match(/\/(?:d|folders)\/([\w-]{15,})(?:\/|$)/);
  return inPath?.[1] || (/^[\w-]{15,}$/.test(u.searchParams.get('id') || '') ? u.searchParams.get('id') : null);
}

export function extractResourceKey(url) {
  return realAddress(url)?.searchParams.get('resourcekey') || null;
}

function attachment(materialId, provider, key, fields) {
  return {
    id: `${materialId}:${provider}:${key}`,
    material_id: materialId,
    filename: fields.title || fields.url || provider,
    title: fields.title || '',
    mime_type: fields.mimeType || '',
    local_path: null,
    download_url: provider === 'link' ? fields.url || null : null,
    source_url: fields.url || null,
    provider,
    file_id: fields.fileId || null,
    ...(fields.resourceKey ? { resource_key: fields.resourceKey } : {}),
    raw: fields.raw
  };
}

function normalizeDriveAttachment(materialId, raw) {
  const file = raw.driveFile || raw;
  const url = file.alternateLink || file.webViewLink || null;
  const fileId = file.id || extractDriveFileId(url);
  return attachment(materialId, 'drive', fileId || hash(url || file.title || materialId), {
    title: file.title || file.name || 'Drive file',
    mimeType: file.mimeType,
    url,
    fileId,
    resourceKey: file.resourceKey || extractResourceKey(url),
    raw
  });
}

/**
 * Files at Google that a teacher only wrote into the text. They are saved like attached ones: once
 * an account is closed, the address alone is worth nothing. `have` are ids that are attached anyway.
 */
export function driveLinksInText(text, have = []) {
  const seen = new Set(have);
  const found = [];
  // An address ends at the first character that these addresses never hold, or where the next one starts.
  for (const word of String(text || '').replace(/&amp;/gi, '&').split(/[^\w\-./?=&%#:~+@]+|(?=https?:\/\/)/i)) {
    const at = word.search(/https?:\/\/|(?:drive|docs|sheets|slides|script|jamboard|vids)\.google\.com\//i);
    // Apps cannot read Forms. Their address stays in the text.
    if (at < 0 || !/google/i.test(word) || /\/forms\//i.test(word)) continue;
    let end = word.length;
    while (/[^\w/=&-]/.test(word[end - 1])) end -= 1; // The full stop after it.
    const url = /^http/i.test(word.slice(at)) ? word.slice(at, end) : `https://${word.slice(at, end)}`;
    const fileId = extractDriveFileId(url);
    if (!fileId || seen.has(fileId)) continue;
    seen.add(fileId);
    found.push({ fileId, url });
  }
  return found;
}

/** What is attached to an item, then what its title and text only link to. */
function attachmentsOf(raw, materialId) {
  const attached = extractAttachments(raw.materials, materialId);
  const linked = driveLinksInText(`${raw.title || ''}\n${raw.description || raw.text || ''}`, attached.map((a) => a.file_id));
  return [...attached, ...linked.map(({ fileId, url }) => ({
    ...normalizeDriveAttachment(materialId, { id: fileId, title: 'Drive file linked in the text', alternateLink: url }), from_text: true
  }))];
}

function normalizeLinkAttachment(materialId, link) {
  const url = link.url || link.href || '';
  const fileId = extractDriveFileId(url);
  if (fileId) {
    return normalizeDriveAttachment(materialId, { id: fileId, title: link.title || 'Drive File', alternateLink: url });
  }
  return attachment(materialId, 'link', hash(url), { title: link.title, mimeType: 'text/uri-list', url, raw: link });
}

function normalizeYoutubeAttachment(materialId, video) {
  const url = video.alternateLink || `https://www.youtube.com/watch?v=${video.id || ''}`;
  return attachment(materialId, 'youtube', hash(url), {
    title: video.title || video.id, mimeType: 'application/vnd.youtube.video', url, fileId: video.id, raw: video
  });
}

function normalizeFormAttachment(materialId, form) {
  const url = form.formUrl || form.responseUrl || form.thumbnailUrl;
  return attachment(materialId, 'form', hash(url || form.title || materialId), {
    title: form.title || 'google-form', mimeType: 'application/vnd.google-apps.form', url, raw: form
  });
}

/** Gemini Gems and NotebookLM notebooks: { id, title, url }, viewable online only. */
function normalizeOnlineTool(materialId, provider, tool) {
  return attachment(materialId, provider, tool.id || hash(tool.url || tool.title || materialId), {
    title: tool.title || provider, url: tool.url, raw: tool
  });
}

/** Something Google added after this was written. Keep everything it said, and say so. */
function normalizeUnknown(materialId, raw) {
  const text = JSON.stringify(raw);
  const url = text.match(/"(https:\/\/[^"\\]+)"/)?.[1];
  const inner = Object.values(raw || {}).find((v) => v && typeof v === 'object') || {};
  return attachment(materialId, 'unknown', hash(text), {
    title: inner.title || inner.name || Object.keys(raw || {})[0] || 'Unknown attachment', url, raw
  });
}

function normalizeAttachment(materialId, material) {
  if (material?.driveFile) return normalizeDriveAttachment(materialId, material.driveFile);
  if (material?.link) return normalizeLinkAttachment(materialId, material.link);
  // Classroom spells it youtubeVideo in teacher materials and youTubeVideo in submissions.
  const video = material?.youtubeVideo || material?.youTubeVideo;
  if (video) return normalizeYoutubeAttachment(materialId, video);
  if (material?.form) return normalizeFormAttachment(materialId, material.form);
  if (material?.gem) return normalizeOnlineTool(materialId, 'gem', material.gem);
  if (material?.notebook) return normalizeOnlineTool(materialId, 'notebook', material.notebook);
  if (material?.alternateLink || material?.webViewLink || (material?.id && material?.title)) {
    return normalizeDriveAttachment(materialId, material);
  }
  if (material?.url || material?.href) return normalizeLinkAttachment(materialId, material);
  return normalizeUnknown(materialId, material);
}

/** One attachment for every entry Google returned, in Google's order. */
export function extractAttachments(materials = [], materialId) {
  return (materials || []).map((material) => normalizeAttachment(materialId, material));
}

/** When the item appeared to the class. */
const shownAt = (item) => item.scheduledTime || item.creationTime || null;

const common = (item) => ({
  created_at: shownAt(item),
  updated_at: item.updateTime || null,
  for_some: item.assigneeMode === 'INDIVIDUAL_STUDENTS', // Given to some students only.
  ...(item.state && item.state !== 'PUBLISHED' ? { state: item.state } : {})
});

/** The student's own work on an item: answer, grade and status, as text. */
export function describeSubmission(sub) {
  return {
    state: sub.state || null,
    late: Boolean(sub.late),
    grade: sub.assignedGrade ?? null,
    answer: sub.shortAnswerSubmission?.answer ?? sub.multipleChoiceSubmission?.answer ?? null,
    updated_at: sub.updateTime || null,
    raw: sub
  };
}

export function normalizeCourseWork(courseId, courseWork, submissions = [], rubric = null) {
  const id = `${courseId}:courseWork:${courseWork.id}`;
  const attachments = attachmentsOf(courseWork, id);

  for (const sub of submissions || []) {
    const subAttachments = sub.assignmentSubmission?.attachments || [];
    for (const att of extractAttachments(subAttachments, `${id}:mine`)) {
      attachments.push({ ...att, material_id: id, filename: `[My Submission] ${att.filename}`, is_submission: true });
    }
  }

  return {
    id,
    course_id: courseId,
    topic_id: courseWork.topicId || null,
    title: courseWork.title || 'Untitled coursework',
    description: courseWork.description || '',
    type: mapCourseWorkType(courseWork),
    due_date: formatDueDate(courseWork.dueDate, courseWork.dueTime),
    local_path: null,
    source_url: courseWork.alternateLink || null,
    ...common(courseWork),
    ...(courseWork.maxPoints != null ? { max_points: courseWork.maxPoints } : {}),
    ...(courseWork.multipleChoiceQuestion?.choices ? { choices: courseWork.multipleChoiceQuestion.choices } : {}),
    ...(rubric ? { rubric } : {}),
    ...(submissions?.length ? { submissions: submissions.map(describeSubmission) } : {}),
    raw: courseWork,
    attachments
  };
}

export function normalizeCourseWorkMaterial(courseId, material) {
  const id = `${courseId}:material:${material.id}`;
  return {
    id,
    course_id: courseId,
    topic_id: material.topicId || null,
    title: material.title || 'Untitled material',
    description: material.description || '',
    type: 'material',
    due_date: null,
    local_path: null,
    source_url: material.alternateLink || null,
    ...common(material),
    raw: material,
    attachments: attachmentsOf(material, id)
  };
}

export function normalizeAnnouncement(courseId, announcement) {
  const id = `${courseId}:announcement:${announcement.id}`;
  return {
    id,
    course_id: courseId,
    topic_id: null,
    title: [...(announcement.text?.split('\n')[0] || '')].slice(0, 120).join('') || 'Announcement',
    description: announcement.text || '',
    type: 'announcement',
    due_date: null,
    local_path: null,
    source_url: announcement.alternateLink || null,
    ...common(announcement),
    raw: announcement,
    attachments: attachmentsOf(announcement, id)
  };
}
