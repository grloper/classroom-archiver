import path from 'node:path';
import { open } from 'node:fs/promises';
import fs from 'fs-extra';
import { config } from '../config.js';
import { closePrivateFiles } from './privateFile.js';

const WINDOWS_RESERVED_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9'
]);

export function safeSegment(input, fallback = 'untitled') {
  const cleaned = String(input || '')
    .slice(0, 4000)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    // Also the invisible marks that turn the direction of writing and so disguise an extension.
    .replace(/[<>:"/\\|?*\x00-\x1f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(?<![. ])[. ]+$/, '');

  const candidate = cleaned || fallback;
  // Windows reserves "con" and also "con.txt". The export writes files with the other two names beside the folders.
  const [stem, ...rest] = candidate.split('.');
  const taken = WINDOWS_RESERVED_NAMES.has(stem.trim().toLowerCase()) || ['course.json', 'topic.json'].includes(candidate.toLowerCase());
  const safe = taken ? [`${stem.trim()}_`, ...rest].join('.') : candidate;
  return cutToFit(safe).replace(/[. ]+$/, '');
}

/** At most 120 characters, and few enough bytes for Linux, where a Hebrew letter takes two and a Korean one more. */
function cutToFit(text) {
  let out = '';
  let bytes = 0;
  for (const char of text.slice(0, 120)) {
    bytes += Buffer.byteLength(char);
    if (bytes > 200) break;
    out += char;
  }
  return out;
}

/**
 * ".pdf", or nothing when what follows the last dot is part of the name, as in
 * "Lesson 1.5 summary". Only letters, digits, - and _ count: the name comes from
 * whoever uploaded the file, and a colon, for example, hides a second file on Windows.
 */
export function realExtension(name) {
  return /^.+(\.[\p{L}\p{N}_-]{1,11})$/su.exec(String(name || ''))?.[1] || '';
}

export function nameWithoutExtension(name) {
  return String(name).slice(0, String(name).length - realExtension(name).length);
}

export function safeFilename(input, fallback = 'file') {
  return safeSegment(input, fallback);
}

export async function ensureProjectFolders(activeConfig = config) {
  await fs.ensureDir(activeConfig.paths.outputRoot);
  await fs.ensureDir(activeConfig.paths.coursesRoot);
  await fs.ensureDir(path.dirname(activeConfig.paths.dbPath));
  await fs.ensureDir(activeConfig.paths.logsDir);
  await fs.ensureDir(activeConfig.paths.sessionsDir);
  await fs.ensureDir(activeConfig.paths.credentialsDir);
  await closePrivateFiles(activeConfig);
}

export function outputRelativePath(absolutePath, activeConfig = config) {
  return path.relative(activeConfig.paths.outputRoot, absolutePath).replaceAll(path.sep, '/');
}

export function resolveOutputPath(relativePath, activeConfig = config) {
  return path.resolve(activeConfig.paths.outputRoot, relativePath);
}

export function materialOutputDir(row, activeConfig = config) {
  const course = safeSegment(row.course_name || row.course_id, 'course');
  const topic = safeSegment(row.topic_title || 'Uncategorized', 'topic');
  const material = safeSegment(row.material_title || row.material_id, 'material');
  return path.join(activeConfig.paths.coursesRoot, course, topic, material);
}

/**
 * Finds a free name and takes it at once, with an empty file. Several downloads
 * run side by side, and two of them may want the same name.
 */
export async function reservePath(targetPath) {
  await fs.ensureDir(path.dirname(targetPath));
  const parsed = path.parse(targetPath);
  for (let index = 1; index < 10_000; index += 1) {
    const candidate = index === 1 ? targetPath : path.join(parsed.dir, `${parsed.name} (${index})${parsed.ext}`);
    try {
      await (await open(candidate, 'wx')).close();
      return candidate;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }

  throw new Error(`Could not allocate a unique path for ${targetPath}`);
}
