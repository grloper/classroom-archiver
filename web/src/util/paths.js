/**
 * Browser-safe filename/path helpers. No node:path dependency.
 *
 * Names must survive being unpacked on Windows, macOS and Linux, so they are
 * cleaned, kept short enough for Windows' 260-character path limit, and made
 * unique without looking at letter case ("A.pdf" and "a.pdf" are one file on
 * Windows). The full, untouched name always stays in the manifest.
 */

const WINDOWS_RESERVED = new Set([
  'con', 'prn', 'aux', 'nul', 'conin$', 'conout$',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9'
]);

// Characters no file system should see: control codes, the Windows-forbidden
// set, and the invisible direction marks that can disguise an extension.
const FORBIDDEN = /[<>:"/\\|?*\x00-\x1f\x7f-\x9f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g;
const LONE_SURROGATE = /\p{Surrogate}/gu; // With the u flag, whole pairs do not match.

/** A name as it really is: marks that turn the direction of writing can make “…fdp.exe” read as “…exe.pdf”. */
export const shownName = (name) => String(name).replace(/[\u202a-\u202e\u2066-\u2069]/g, '');

/** Cut to `max` UTF-16 units without splitting an emoji or leaving a dangling joiner. */
function cut(text, max) {
  if (text.length <= max) return text;
  let out = '';
  for (const char of text) {
    if (out.length + char.length > max) break;
    out += char;
  }
  return out.replace(/[\u200d\ufe0f\s.]+$/u, '');
}

/** No real name is this long, and cleaning one that is would take ages. Its end is kept, for the extension. */
const middleCut = (text) => (text.length > 4000 ? `${text.slice(0, 3800)}${text.slice(-200)}` : text);

export function safeSegment(input, fallback = 'untitled', max = 120) {
  const cleaned = middleCut(String(input ?? ''))
    .replace(LONE_SURROGATE, ' ')
    .normalize('NFC')
    .replace(FORBIDDEN, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let end = cleaned.length;
  while (end && '. '.includes(cleaned[end - 1])) end -= 1; // Windows drops these.
  const short = cut(cleaned.slice(0, end), max) || fallback;
  // Windows reserves "CON" and also "CON.pdf".
  const [stem, ...rest] = short.split('.');
  return WINDOWS_RESERVED.has(stem.trim().toLowerCase()) ? [`${stem.trim()}_`, ...rest].join('.') : short;
}

/** Like safeSegment, but a long name is cut before its extension, never through it. */
export function safeFilename(input, fallback = 'file', max = 120) {
  const name = safeSegment(input, fallback, Number.MAX_SAFE_INTEGER);
  if (name.length <= max) return name;
  const ext = extname(name);
  return `${cut(name.slice(0, name.length - ext.length), max - ext.length) || fallback}${ext}`;
}

export function joinPath(...parts) {
  return parts
    .filter((p) => p != null && p !== '')
    .map((p) => String(p).replace(/^\/+|\/+$/g, ''))
    .join('/');
}

/** A real extension is short and has no spaces: "Lesson 1.5 summary" has none. */
export function extname(name = '') {
  const base = String(name).split('/').pop();
  const match = /^.+(\.[\p{L}\p{N}_-]{1,11})$/su.exec(base);
  return match ? match[1] : '';
}

export function stripExt(name = '') {
  const ext = extname(name);
  return ext ? String(name).slice(0, -ext.length) : String(name);
}

/** The form under which two paths collide on a case-insensitive disk. */
export function pathKey(path) {
  return String(path).normalize('NFC').toLowerCase();
}

/** Given a set of already-used paths, return a unique variant of `path`. */
export function uniquePath(path, used) {
  const ext = extname(path);
  const base = ext ? path.slice(0, -ext.length) : path;
  let candidate = path;
  for (let i = 2; used.has(pathKey(candidate)); i += 1) candidate = `${base} (${i})${ext}`;
  used.add(pathKey(candidate));
  return candidate;
}
