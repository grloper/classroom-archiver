/**
 * What the app may do with an address that somebody else wrote. Archives,
 * share links and class items can come from anyone, so an address is checked
 * here before it becomes a link, a label or a request.
 */

/** The parsed address, or null. (URL.canParse would do, but browsers from before 2023 do not have it.) */
export function parseUrl(url, base) {
  try {
    return new URL(url, base);
  } catch {
    return null;
  }
}

/** Only web addresses may become links. */
export function safeUrl(url) {
  const text = String(url ?? '').trim();
  return /^https?:\/\//i.test(text) && parseUrl(text) ? text : null;
}

export const linkHost = (url) => (safeUrl(url) ? new URL(safeUrl(url)).hostname.replace(/^www\./, '') : '');

export const underGoogle = (host) => host === 'google.com' || host.endsWith('.google.com');

/** Words for a link that say where it really goes. Google's name is used only for Google's own sites. */
export function openLabel(url, host = 'classroom.google.com', label = 'Open in Classroom') {
  const there = linkHost(url);
  return there === host || (host === 'google.com' && underGoogle(there)) ? label : `Open ${there}`;
}

/**
 * Names of machines inside a home, a school or this computer. A link in a class
 * must not make the browser of whoever archives it call on them.
 */
export function isPrivateHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[')) return true; // Nobody links to a bare IPv6 address in a class.
  if (/^\d+(\.\d+){3}$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b < 32) || (a === 100 && b >= 64 && b < 128);
  }
  return !host.includes('.') || /\.(localhost|local|internal|intranet|lan|home|corp|home\.arpa)$/.test(host);
}

/**
 * The address to read an archive from. Some sites show a page around a file and
 * keep the file itself at a second address that other pages may read.
 */
export function archiveAddress(typed, base) {
  const url = parseUrl(String(typed).trim(), base);
  if (!url) throw new Error('That is not a web address. It should start with https://');
  if (url.protocol !== 'https:' && !(base && url.origin === new URL(base).origin)) throw new Error('Archives open only from addresses that start with https://');
  url.username = '';
  url.password = '';
  const parts = url.pathname.split('/');
  if (url.hostname === 'github.com' && ['blob', 'raw'].includes(parts[3])) {
    return `https://raw.githubusercontent.com/${[...parts.slice(1, 3), ...parts.slice(4)].join('/')}`;
  }
  if (/^(www\.)?dropbox\.com$/.test(url.hostname)) {
    url.hostname = 'dl.dropboxusercontent.com';
    url.searchParams.delete('dl');
  }
  return url.toString();
}
