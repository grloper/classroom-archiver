import crypto from 'node:crypto';

function hash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
}

export function formatDueDate(dueDate, dueTime) {
  if (!dueDate?.year || !dueDate?.month || !dueDate?.day) return null;

  const yyyy = String(dueDate.year).padStart(4, '0');
  const mm = String(dueDate.month).padStart(2, '0');
  const dd = String(dueDate.day).padStart(2, '0');

  if (!dueTime) return `${yyyy}-${mm}-${dd}`;

  const hour = String(dueTime.hours || 0).padStart(2, '0');
  const minute = String(dueTime.minutes || 0).padStart(2, '0');
  const second = String(dueTime.seconds || 0).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}T${hour}:${minute}:${second}`;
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
    raw: course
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

function normalizeDriveAttachment(materialId, driveFile) {
  const file = driveFile.driveFile || driveFile;
  const fileId = file.id || hash(file.alternateLink || file.title || materialId);
  return {
    id: `${materialId}:drive:${fileId}`,
    material_id: materialId,
    filename: file.title || file.name || fileId,
    mime_type: file.mimeType || '',
    local_path: null,
    download_url: null,
    source_url: file.alternateLink || file.webViewLink || null,
    provider: 'drive',
    file_id: fileId,
    raw: driveFile
  };
}

const GOOGLE_FILE_HOST = /^(drive|drive\.usercontent|docs|sheets|slides|spreadsheets|script|jamboard|vids)\.google\.com$/;

/** Links copied out of Docs or Gmail go through google.com/url, which names the real address in `q`. */
function realAddress(url) {
  const parse = (text) => (typeof text === 'string' && URL.canParse(text) ? new URL(text) : null);
  const u = parse(url);
  if (!u || !/^www\.google\.com$/.test(u.hostname) || u.pathname !== '/url') return u;
  return parse(u.searchParams.get('q') || u.searchParams.get('url')) || u;
}

/** Drive id inside a Google Drive/Docs link. Links to other sites never count, whatever they look like. */
export function extractDriveFileId(url) {
  const parsed = realAddress(url);
  if (!parsed || !GOOGLE_FILE_HOST.test(parsed.hostname)) return null;
  const inPath = parsed.pathname.match(/\/(?:d|folders)\/([\w-]{15,})(?:\/|$)/);
  const inQuery = /^[\w-]{15,}$/.test(parsed.searchParams.get('id') || '') ? parsed.searchParams.get('id') : null;
  return inPath?.[1] || inQuery;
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
  return [...attached, ...linked.map(({ fileId, url }) => normalizeDriveAttachment(materialId, { id: fileId, title: 'Drive file linked in the text', alternateLink: url }))];
}

function normalizeLinkAttachment(materialId, link) {
  const url = link.url || link.href || '';
  const fileId = extractDriveFileId(url);
  if (fileId) {
    return normalizeDriveAttachment(materialId, {
      id: fileId,
      title: link.title || 'Drive File',
      alternateLink: url
    });
  }
  const id = `${materialId}:link:${hash(url)}`;
  return {
    id,
    material_id: materialId,
    filename: link.title || url || 'link',
    mime_type: 'text/uri-list',
    local_path: null,
    download_url: url,
    source_url: url,
    provider: 'link',
    file_id: null,
    raw: link
  };
}

function normalizeYoutubeAttachment(materialId, video) {
  const url = video.alternateLink || `https://www.youtube.com/watch?v=${video.id || ''}`;
  return {
    id: `${materialId}:youtube:${hash(url)}`,
    material_id: materialId,
    filename: video.title || video.id || 'youtube-video',
    mime_type: 'application/vnd.youtube.video',
    local_path: null,
    download_url: null,
    source_url: url,
    provider: 'youtube',
    file_id: video.id || null,
    raw: video
  };
}

function normalizeFormAttachment(materialId, form) {
  const url = form.formUrl || form.responseUrl || form.thumbnailUrl;
  return {
    id: `${materialId}:form:${hash(url || form.title || materialId)}`,
    material_id: materialId,
    filename: form.title || 'google-form',
    mime_type: 'application/vnd.google-apps.form',
    local_path: null,
    download_url: null,
    source_url: url || null,
    provider: 'form',
    file_id: null,
    raw: form
  };
}

/** Gemini Gems, NotebookLM notebooks, and kinds Google adds later: the link and Google's own words are kept. */
function normalizeOtherAttachment(materialId, material) {
  const [kind, value] = Object.entries(material).find(([, v]) => v && typeof v === 'object') || ['unknown', material];
  const url = value.url || value.alternateLink || null;
  return {
    id: `${materialId}:${kind}:${hash(JSON.stringify(material))}`,
    material_id: materialId,
    filename: value.title || value.name || kind,
    mime_type: '',
    local_path: null,
    download_url: null,
    source_url: url,
    provider: ['gem', 'notebook'].includes(kind) ? kind : 'unknown',
    file_id: null,
    raw: material
  };
}

/** One attachment for every entry Google returned; none is dropped because its kind is new. */
export function extractAttachments(materials = [], materialId) {
  const attachments = [];

  for (const material of materials || []) {
    if (!material) continue;
    // Classroom spells it youtubeVideo in teacher materials and youTubeVideo in submissions.
    const video = material.youtubeVideo || material.youTubeVideo;
    if (material.driveFile) attachments.push(normalizeDriveAttachment(materialId, material.driveFile));
    else if (material.link) attachments.push(normalizeLinkAttachment(materialId, material.link));
    else if (video) attachments.push(normalizeYoutubeAttachment(materialId, video));
    else if (material.form) attachments.push(normalizeFormAttachment(materialId, material.form));
    else if (material.id || material.alternateLink || material.webViewLink) {
      attachments.push(normalizeDriveAttachment(materialId, material));
    } else if (material.url || material.href) {
      attachments.push(normalizeLinkAttachment(materialId, material));
    } else attachments.push(normalizeOtherAttachment(materialId, material));
  }

  // The same thing attached twice to one item is two attachments.
  const seen = new Set();
  for (const attachment of attachments) {
    const base = attachment.id;
    for (let n = 2; seen.has(attachment.id); n += 1) attachment.id = `${base}#${n}`;
    seen.add(attachment.id);
  }
  return attachments;
}

export function normalizeCourseWork(courseId, courseWork, submissions = []) {
  const id = `${courseId}:courseWork:${courseWork.id}`;
  const attachments = attachmentsOf(courseWork, id);

  for (const sub of submissions || []) {
    const subAttachments = sub.assignmentSubmission?.attachments || [];
    for (const a of subAttachments) {
      const extracted = extractAttachments([a], id);
      extracted.forEach((att) => {
        att.filename = `[My Submission] ${att.filename}`;
        att.is_submission = true;
        attachments.push(att);
      });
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
    title: announcement.text?.split('\n')[0]?.slice(0, 120) || 'Announcement',
    description: announcement.text || '',
    type: 'announcement',
    due_date: null,
    local_path: null,
    source_url: announcement.alternateLink || null,
    raw: announcement,
    attachments: attachmentsOf(announcement, id)
  };
}
