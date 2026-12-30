/**
 * Receives Google's answer after the sign-in in the browser, as Google asks of
 * programs on a computer (RFC 8252 and RFC 7636).
 *
 * Any page in the browser can call this address too. So only an answer that
 * carries the secret `state` of this very sign-in counts, and the code in it is
 * worth nothing without the `verifier`, which never leaves this program.
 */
import http from 'node:http';
import crypto from 'node:crypto';

const PATH = '/oauth2callback';
const secret = () => crypto.randomBytes(32).toString('base64url');

function same(a, b) {
  const [x, y] = [a, b].map((v) => crypto.createHash('sha256').update(String(v)).digest());
  return crypto.timingSafeEqual(x, y);
}

function page(response, status, title, text = '') {
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
    connection: 'close'
  });
  response.end(`<!doctype html><title>${title}</title><h1>${title}</h1><p>${text}</p>`);
}

export async function startLoopbackReceiver() {
  const state = secret();
  const verifier = secret();
  let settle;
  const answer = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  answer.catch(() => {}); // Heard by waitForCode; an earlier refusal must not end the program.

  const server = http.createServer((request, response) => {
    const { pathname, searchParams } = URL.canParse(request.url, 'http://localhost') ? new URL(request.url, 'http://localhost') : {};
    if (request.method !== 'GET' || pathname !== PATH || !same(searchParams.get('state'), state)) {
      page(response, 404, 'Waiting for Google authorization');
      return;
    }
    const code = searchParams.get('code');
    if (!code) {
      page(response, 400, 'Google authorization failed', 'You can close this tab.');
      settle.reject(new Error(`Google authorization failed: ${String(searchParams.get('error') || 'no code').replace(/[^\w -]/g, '').slice(0, 80)}`));
      return;
    }
    page(response, 200, 'Authorization complete', 'You can close this tab and return to the terminal.');
    settle.resolve(code);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const close = () => {
    server.close();
    // Browsers keep spare connections open, which would keep the program waiting.
    setTimeout(() => server.closeAllConnections(), 500).unref();
  };
  return {
    redirectUri: `http://127.0.0.1:${server.address().port}${PATH}`,
    state,
    verifier,
    challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    close,
    waitForCode: () => answer.finally(close)
  };
}
