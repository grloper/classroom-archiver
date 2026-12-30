/**
 * Who may talk to the local server.
 *
 * It listens only on this computer, but every website that is open in the
 * browser can also send requests to this computer. The server reads grades and
 * opens files, so it answers its own page and programs started here, and
 * nobody else.
 */
import path from 'node:path';

const IP_ADDRESS = /^(\d{1,3}(\.\d{1,3}){3}|\[[\da-f:.]+\])$/i;

/** Splits "localhost:4317" into its name and port. */
function splitHost(value) {
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(String(value || '').toLowerCase());
  return match ? { name: match[1], port: Number(match[2] || 80) } : null;
}

/** A website can point its own name at this computer, but then the browser still sends that name. */
function isOurName(value, { host, port }) {
  const asked = splitHost(value);
  if (!asked || asked.port !== Number(port)) return false;
  if (['localhost', '127.0.0.1', '[::1]', String(host).toLowerCase()].includes(asked.name)) return true;
  // Somebody who opens the server to their network on purpose reaches it by number.
  return ['0.0.0.0', '::'].includes(host) && IP_ADDRESS.test(asked.name);
}

/** Returns null if the request may go on, or the reason why not. */
export function refuse({ method, url, headers }, listening) {
  if (!isOurName(headers.host, listening)) return 'unknown_host';
  const { origin } = headers;
  if (origin !== undefined) {
    const ours = /^http:\/\//.test(origin) && isOurName(origin.slice('http://'.length), listening);
    return ours ? null : 'other_website';
  }
  const site = headers['sec-fetch-site'];
  if (site === undefined || site === 'same-origin' || site === 'none') return null;
  // A link on another page may lead a person to our page. It may do nothing else.
  const visit = method === 'GET' && /^\/(index\.html)?(\?|$)/.test(url) && headers['sec-fetch-mode'] === 'navigate' && headers['sec-fetch-dest'] === 'document';
  return visit ? null : 'other_website';
}

/**
 * The page takes its libraries from two addresses, by exact version, and four of
 * the five also by checksum. It can send requests only to this server, and no
 * other site can put it in a frame.
 */
export const SAFE_HEADERS = {
  'content-security-policy': [
    "default-src 'none'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://unpkg.com/react@18.3.1/ https://unpkg.com/react-dom@18.3.1/ https://unpkg.com/@babel/standalone@7.29.21/ https://unpkg.com/lucide@1.97.0/ https://cdn.tailwindcss.com/3.4.17",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com',
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'"
  ].join('; '),
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'cache-control': 'no-store'
};

export const BODY_LIMIT = 5 * 1024 * 1024;

/** The JSON of a request, or null if it is not JSON. Refuses to collect without end. */
export async function readJson(request, limit = BODY_LIMIT) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('That is too big.'), { statusCode: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

/** `child` as a full path if it lies inside `parent`, otherwise null. */
export function inside(parent, child) {
  const root = path.resolve(parent);
  const full = path.resolve(root, child);
  return full.startsWith(root.endsWith(path.sep) ? root : root + path.sep) ? full : null;
}
