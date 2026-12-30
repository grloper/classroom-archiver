/**
 * Decides where every downloaded file lives inside the archive.
 *
 * Runs once, after all downloads ended, and walks the classroom in its own
 * order. File names therefore depend only on what is in the classroom, never
 * on which download happened to finish first.
 *
 * Limits keep the whole path near 200 characters at most, so the .zip can be
 * unpacked in a normal Windows folder (260-character limit). Full names stay in the
 * manifest.
 */
import { safeFilename, safeSegment, joinPath, uniquePath, pathKey } from '../util/paths.js';

const LIMIT = { course: 28, topic: 28, item: 40, folder: 24, file: 50 };

function uniqueDir(parent, name, limit, used) {
  const base = safeSegment(name, 'untitled', limit);
  let dir = joinPath(parent, base);
  for (let i = 2; used.has(pathKey(dir)); i += 1) dir = joinPath(parent, `${base} (${i})`);
  used.add(pathKey(dir));
  return dir;
}

/** Fills local_path / downloaded_files on each attachment and returns Map(path → { blob, mimeType }). */
export function layOutFiles(entities, results) {
  const files = new Map();
  const used = new Set(); // Files and folders together: one name can only be one of them.
  const courseDirs = new Map();
  const topicDirs = new Map();
  const topics = new Map(entities.topics.map((t) => [`${t.course_id}/${t.id}`, t]));
  const folders = new Map(); // folder attachment id → directory

  // By id, because Google may return classes with one name in another order next time.
  for (const course of [...entities.courses].sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1))) {
    courseDirs.set(course.id, uniqueDir('courses', course.name || course.id, LIMIT.course, used));
  }
  for (const material of entities.materials) {
    const parent = courseDirs.get(material.course_id);
    const topicKey = `${material.course_id}/${material.topic_id || ''}`;
    if (!topicDirs.has(topicKey)) {
      topicDirs.set(topicKey, uniqueDir(parent, topics.get(topicKey)?.title || 'Uncategorized', LIMIT.topic, used));
    }
    const itemDir = uniqueDir(topicDirs.get(topicKey), material.title || material.id, LIMIT.item, used);
    const mineDir = joinPath(itemDir, 'My submission');
    used.add(pathKey(mineDir));

    for (const attachment of material.attachments) {
      const result = results.get(attachment.id);
      if (!result) continue;
      const dir = folders.get(attachment.parent_id) || (attachment.is_submission ? mineDir : itemDir);
      if (result.children) {
        // Nested folders stay side by side, which keeps deep trees within the path limit.
        const label = [attachment.folder_path, result.name || attachment.title].filter(Boolean).join(' - ');
        folders.set(attachment.id, uniqueDir(itemDir, label, LIMIT.folder, used));
      }
      const saved = result.files.map((file) => {
        const path = uniquePath(joinPath(dir, safeFilename(file.name, 'file', LIMIT.file)), used);
        files.set(path, { blob: file.blob, mimeType: file.mimeType });
        return {
          label: file.label, filename: file.name, mime_type: file.mimeType, local_path: path,
          bytes: file.bytes, sha256: file.sha256
        };
      });
      applyResult(attachment, result, saved);
    }
  }
  return files;
}

const STATUS = { saved: 'complete', partial: 'partial', link_only: 'link_only', failed: 'failed', not_asked: 'not_asked', folder: 'folder' };

function applyResult(attachment, result, saved) {
  const primary = saved.find((f) => f.label !== 'shortcut');
  const main = attachment.is_submission ? '[My Submission] ' : '';
  Object.assign(attachment, {
    filename: primary ? `${main}${primary.filename}` : result.name ? `${main}${result.name}` : attachment.filename,
    mime_type: primary?.mime_type || result.google_type || attachment.mime_type,
    source_url: attachment.source_url || result.link || null,
    local_path: primary?.local_path ?? null,
    bytes: primary ? saved.reduce((sum, f) => sum + (f.label === 'shortcut' ? 0 : f.bytes), 0) : null,
    sha256: primary?.sha256 ?? null,
    modified_at: result.modified_at ?? null,
    status: STATUS[result.state],
    downloaded_files: saved
  });
  for (const key of ['code', 'reason', 'help', 'detail', 'note']) if (result[key]) attachment[key] = result[key];
  if (result.retryable) attachment.retryable = true;
  if (result.state !== 'saved' && result.reason) attachment.skipped_reason = result.reason;
}
