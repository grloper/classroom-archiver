/**
 * Turns a technical failure into what the person needs: what happened, in
 * plain words, and what they can do about it. `retryable` marks the ones that
 * can succeed on another try without anybody changing anything at Google.
 */

const entry = (code, reason, help, retryable = false) => ({ code, reason, help, retryable });

export const REASONS = {
  no_access: entry(
    'no_access',
    'Google says this file does not exist or is not shared with this account.',
    'Open the link while signed in to this account. If it asks for permission, press “Request access” or ask the teacher or the file’s owner to share it, then try the failed items again. If the file was deleted, only its owner can restore it.'
  ),
  download_off: entry(
    'download_off',
    'The owner lets people view this file but turned off downloading.',
    'Ask the owner to allow downloading (in Drive: Share → settings → “Viewers can download”), then try the failed items again.'
  ),
  abusive: entry(
    'abusive',
    'Google flagged this file as malware or spam and only lets its owner download it.',
    'Ask the owner for a clean copy.'
  ),
  download_quota: entry(
    'download_quota',
    'Too many people downloaded this file lately, so Google paused downloads of it.',
    'Google usually lifts this within 24 hours. Try the failed items again tomorrow.',
    true
  ),
  daily_limit: entry(
    'daily_limit',
    'The Google project behind this app used up its requests for today.',
    'Try the failed items again tomorrow.',
    true
  ),
  no_course: entry(
    'no_course',
    'This account has no such class.',
    'Check that the address is of a class you are in, and that you signed in with the right account.'
  ),
  rubrics_refused: entry(
    'rubrics_refused',
    'Google does not show the rubrics of this class to this account.',
    'Open the assignment in Classroom to see its rubric.'
  ),
  rubrics_some: entry(
    'rubrics_some',
    'Google refused the rubrics of some assignments to this account.',
    'Open those assignments in Classroom to see their rubrics.'
  ),
  linked_file: entry(
    'linked_file',
    'This link points to a file on another website, and that website did not let the app read it. Only the address is saved.',
    'Open the link and download the file yourself.'
  ),
  linked_file_endless: entry(
    'linked_file_endless',
    'This link points to a file on another website that is over 2 GB or arrives too slowly to be saved here. Only the address is saved.',
    'Open the link and download the file yourself.'
  ),
  linked_file_busy: entry(
    'linked_file_busy',
    'This link points to a file on another website, which did not answer properly. Only the address is saved.',
    'Try the failed items again, or open the link and download the file yourself.',
    true
  ),
  too_big_to_export: entry(
    'too_big_to_export',
    'Google does not export documents over 10 MB in this format.',
    'Open the document and use File → Download, which has no such limit.'
  ),
  not_exportable: entry(
    'not_exportable',
    'Google has no downloadable format for this kind of file.',
    'Open it from its link while the account still has access.'
  ),
  missing_permission: entry(
    'missing_permission',
    'The sign-in did not include permission to read this.',
    'Sign in again and leave every box on Google’s permission screen ticked, then try the failed items again.',
    true
  ),
  api_off: entry(
    'api_off',
    'The Google project behind this app has this Google API switched off.',
    'Whoever set up the app’s Client ID needs to enable the Classroom API and the Drive API in Google Cloud.'
  ),
  admin_block: entry(
    'admin_block',
    'The school’s Google administrator blocks apps from reading this.',
    'Ask the school’s administrator to allow this app, or download these files by hand from Drive.'
  ),
  not_allowed: entry(
    'not_allowed',
    'Google refused: this account is not allowed to see this.',
    'Ask the teacher or the owner for access, then try the failed items again.'
  ),
  signed_out: entry(
    'signed_out',
    'The Google sign-in ended before this was read.',
    'Sign in again and try the failed items again.',
    true
  ),
  busy: entry(
    'busy',
    'Google was too busy or limited the number of requests.',
    'Wait a few minutes and try the failed items again.',
    true
  ),
  network: entry(
    'network',
    'The connection dropped and did not come back in time.',
    'Check the internet connection and try the failed items again.',
    true
  ),
  damaged: entry(
    'damaged',
    'The file arrived damaged several times: its checksum does not match Google’s.',
    'Try the failed items again. If it repeats, download the file by hand from Drive.',
    true
  ),
  web_page: entry(
    'web_page',
    'This is a link to a website. The address is saved; the page itself is not.',
    'Open the link and save the page yourself if you need it offline.'
  ),
  video: entry(
    'video',
    'The video stays on YouTube. Its address is saved.',
    'It keeps working for as long as the video stays online.'
  ),
  form: entry(
    'form',
    'Google does not let apps download Forms or the answers you gave. The address is saved.',
    'Open the form and print it to PDF if you need a copy.'
  ),
  online_only: entry(
    'online_only',
    'This exists only as an online Google tool. Its address is saved.',
    'Open it from its link while the account still has access.'
  ),
  unknown_kind: entry(
    'unknown_kind',
    'Classroom returned a kind of attachment this app does not know. Everything Google said about it is kept in the archive.',
    'Open the item in Classroom to see it.'
  ),
  not_asked: entry(
    'not_asked',
    'Downloading files was switched off for this archive.',
    'Run it again with “Download attached files” ticked.'
  ),
  other: entry('other', 'Google returned an unexpected error.', 'Try the failed items again.', true)
};

export function explain(err) {
  const pick = (code) => ({ ...REASONS[code], detail: err?.message || '' });
  const { status, reason = '' } = err || {};
  const text = err?.message || '';
  if (REASONS[err?.code]) return pick(err.code);
  if (/scope/i.test(reason) || reason === 'insufficientPermissions' || /insufficient authentication scopes/i.test(text)) {
    return pick('missing_permission');
  }
  if (['accessNotConfigured', 'SERVICE_DISABLED'].includes(reason)) return pick('api_off');
  if (['domainPolicy', 'ClassroomApiDisabled', 'ClassroomDisabled'].includes(reason) || /ClassroomApiDisabled|ClassroomDisabled/.test(text)) {
    return pick('admin_block');
  }
  if (/^dailyLimitExceeded/.test(reason)) return pick('daily_limit');
  if (reason === 'cannotDownloadAbusiveFile') return pick('abusive');
  if (reason === 'cannotDownloadFile') return pick('download_off');
  if (reason === 'downloadQuotaExceeded') return pick('download_quota');
  if (reason === 'exportSizeLimitExceeded') return pick('too_big_to_export');
  if (['fileNotExportable', 'fileNotDownloadable'].includes(reason)) return pick('not_exportable');
  if (status === 401) return pick('signed_out');
  if (status === 404) return pick('no_access');
  if (status === 429 || status >= 500 || reason === 'no_answer' || /rate|quota|EXHAUSTED/i.test(reason)) return pick('busy');
  if (status === 403) return pick('not_allowed');
  if (status === 0) return pick('network');
  return pick('other');
}
