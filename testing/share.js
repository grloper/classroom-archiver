/**
 * Presses the app's own buttons in frames of two widths, in a real browser, and says what came out:
 * an archive run against the made-up Google, the .zip, every way of sharing, and opening each again.
 *
 * Open testing/share.html?widths=360,1280. `app` can point to another copy of the app on the same
 * site, to compare before and after. `hosted` is an uploaded archive for the Share window to link to.
 */
import { install } from './fake-classroom.js';
import { longArchive } from './phone.js';
import { readZip } from '../web/src/util/zip.js';

const ask = new URLSearchParams(location.search);
const widths = (ask.get('widths') || '360,1280').split(',').map(Number);
const app = new URL(ask.get('app') || '../web/index.html', location.href).href;
const only = ask.get('only')?.split(',');
const out = document.getElementById('out');
const lines = [];
const say = (text) => { lines.push(text); out.textContent = lines.join('\n'); };
const wait = (ms) => new Promise((done) => { setTimeout(done, ms); });

async function until(what, find, tries = 600) {
  for (let n = 0; n < tries; n += 1) {
    const found = find();
    if (found) return found;
    await wait(100);
  }
  throw new Error(`waited for ${what} in vain`);
}

async function open(width, hash) {
  const frame = document.createElement('iframe');
  frame.style.cssText = `width:${width}px;height:700px`;
  frame.src = `${app}${hash}`;
  await new Promise((done) => { frame.onload = done; document.getElementById('frames').append(frame); });
  const win = frame.contentWindow;
  const page = {
    win,
    saved: [],
    text: () => win.document.body.textContent,
    all: (selector) => [...win.document.querySelectorAll(selector)].filter((n) => n.getClientRects().length),
    press: async (selector, text) => { (await until(text, () => page.all(selector).find((n) => text.test(n.textContent + n.title)))).click(); await wait(250); },
    give: (blob, name) => {
      const input = win.document.querySelector('.dropzone input');
      const drop = new win.DataTransfer();
      drop.items.add(new win.File([blob], name, { type: blob.type }));
      input.files = drop.files;
      input.dispatchEvent(new win.Event('change', { bubbles: true }));
    },
    close: () => { page.saved = []; frame.remove(); }
  };
  // What the app saves is kept here instead of going to the computer.
  const make = win.URL.createObjectURL.bind(win.URL);
  win.URL.createObjectURL = (blob) => { page.saved.push(blob); return make(blob); };
  const click = win.HTMLAnchorElement.prototype.click;
  win.HTMLAnchorElement.prototype.click = function press() { if (!this.download) click.call(this); };
  await until('the app', () => page.all('.topbar').length);
  return page;
}

/** The saved .zip, copied out of its frame: a Blob cannot be read any more once its frame is gone. */
async function zipOf(page) {
  const blob = await until('a .zip', () => page.saved.find((b) => /zip/.test(b.type)));
  return new Blob([await blob.arrayBuffer()], { type: blob.type });
}

const read = async (zip, name) => (await zip.entries.find((e) => e.name === name).blob()).text();
const things = (page) => page.all('.stat, .stats > *').map((n) => n.textContent).join(' ') || page.all('.course-card').length;
async function manifest(blob) {
  const zip = await readZip(blob);
  const { graph, report } = JSON.parse(await read(zip, 'manifest.json'));
  const items = graph.courses.flatMap((c) => c.topics.flatMap((t) => t.materials));
  return { zip, items, report, files: zip.entries.filter((e) => e.name.startsWith('files/') || e.name.startsWith('courses/')).length };
}

const checks = {
  /** A whole run, saved, and opened again from the .zip. */
  async save(width) {
    const page = await open(width, '#/scrape');
    install({ target: page.win });
    page.win.google = { accounts: { oauth2: { initTokenClient: (c) => ({ requestAccessToken: () => setTimeout(() => c.callback({ access_token: 'token-1', expires_in: 3600, scope: c.scope }), 50) }), revoke() {} } } };
    const id = page.win.document.querySelector('.field input');
    id.value = 'made-up-test.apps.googleusercontent.com';
    for (const type of ['input', 'change']) id.dispatchEvent(new page.win.Event(type, { bubbles: true }));
    await page.press('button', /Sign in with Google/);
    await until('the list of classes', () => page.all('.course-picker-trigger').some((n) => /All courses/.test(n.textContent)));
    const seen = [page.all('button, .course-picker-trigger').map((n) => n.textContent.trim()).filter(Boolean).join(' / '), page.all('label').map((n) => n.textContent.trim()).join(' / ')].join(' // ');
    await page.press('button', /Start archiving/);
    await until('the end of the run', () => page.all('button').some((n) => /Open and save it/.test(n.textContent)), 1500);
    say(`  words on the page: ${seen} / ${page.all('button').map((n) => n.textContent.trim()).filter((t) => /again|save it/.test(t)).join(' / ')}`);
    await page.press('button', /Open and save it/);
    await page.press('.topbar button', /Export/);
    await page.press('button, .export-option', /Download \.zip/);
    const blob = await zipOf(page);
    const { zip, items, report, files } = await manifest(blob);
    say(`  saved: ${blob.size} bytes, ${files} files, ${JSON.stringify(report.attachments)}, counts match: ${report.counts_match}`);
    for (const a of items.find((m) => m.title === 'קבצים מאחורי קישורים')?.attachments || []) {
      const entry = a.local_path && zip.entries.find((e) => e.name.endsWith(a.local_path));
      const start = entry ? (await (await entry.blob()).slice(0, 5).text()) : '';
      say(`    ${a.status}: ${a.filename}${entry ? `, ${a.bytes} bytes, begins with ${start}` : ''}${a.reason ? ` (${a.reason})` : ''}`);
    }
    page.saved = [];
    await page.press('.topbar button', /Export/);
    await page.press('button, .export-option', /copy for sharing/);
    const copy = await zipOf(page);
    page.win.onbeforeunload = null;
    page.close();
    const shared = await manifest(copy);
    say(`  copy for sharing: ${copy.size} bytes, ${shared.files} files, own work in it: ${shared.items.some((m) => m.submissions || m.attachments.some((a) => a.is_submission))}`);
    for (const [name, what] of [['the .zip', blob], ['the copy for sharing', copy]]) {
      const again = await open(width, '#/');
      again.give(what, 'made-up.zip');
      await until('the archive', () => again.win.document.querySelector('.viewer'));
      await wait(500);
      say(`  ${name} opens: ${things(again)}`);
      await again.press('.course-card, .course-item', /ביולוגיה/);
      await again.press('.attach', /דף עבודה|הורדה/);
      const view = await until('the preview', () => again.win.document.querySelector('.modal-overlay iframe, .modal-overlay embed, .modal-overlay object, .modal-overlay img'));
      say(`    a PDF is shown in <${view.tagName.toLowerCase()}> from ${String(view.src || view.data).slice(0, 5)}`);
      if (name === 'the .zip' && !ask.has('keep')) again.close(); // The other one stays on screen to be looked at.
    }
  },

  /** Links: short, long, written another way, cut, and too much for a link. */
  async links(width) {
    const small = { format: 'classroom-archive', version: 1, meta: { title: 'קטן' }, graph: { courses: [{ id: 'c', name: 'שיעור קטן 🧪', topics: [{ id: 't', title: 'נושא', materials: [{ id: 'm', title: 'מטלה ראשונה', type: 'material', attachments: [] }] }] }] } };
    const year = longArchive().archive;
    const big = structuredClone(year);
    big.graph.courses = Array.from({ length: 6 }, (_, n) => year.graph.courses.map((c) => ({ ...c, id: `${n}-${c.id}`, name: `${c.name} ${n}`, topics: c.topics.map((t) => ({ ...t, id: `${n}-${t.id}`, materials: t.materials.map((m) => ({ ...m, id: `${n}-${m.id}`, attachments: m.attachments.map((a) => ({ ...a, id: `${n}-${a.id}` })) })) })) }))).flat();
    for (const [name, archive, expected] of [['a short link', small, /מטלה ראשונה|שיעור קטן/], ['a long link', year, /Class 5/], ['a very long link', big, /Class 5 5/]]) {
      const page = await open(width, '#/');
      page.give(new Blob([JSON.stringify(archive)], { type: 'application/json' }), 'made-up.json');
      await until('the archive', () => page.win.document.querySelector('.viewer'));
      await page.press('.topbar button', /Share/);
      const link = await until('the link', () => page.win.document.querySelector('.modal-overlay input[aria-label="Share link"], .modal-overlay textarea')?.value || (/too much for a link/.test(page.text()) && 'none'));
      const advice = /some chats cut long links|too much for a link/.exec(page.text())?.[0] || 'no advice';
      page.close();
      if (link === 'none') { say(`  ${name}: not offered, ${advice}`); continue; }
      const hash = link.slice(link.indexOf('#'));
      const same = link.startsWith(app.split('#')[0]);
      const tries = { 'as it is': hash, 'with a full stop after it': `${hash}.`, 'written as #%2F': `#${encodeURIComponent(hash.slice(1))}`, 'cut in half': hash.slice(0, hash.length / 2) };
      for (const [how, address] of Object.entries(tries)) {
        const start = performance.now();
        const other = await open(width, address);
        const result = await until('an answer', () => (expected.test(other.text()) && 'opens') || (/not whole/.test(other.text()) && 'says that it is not whole'));
        say(`  ${name} (${link.length} characters, ${advice}, own address ${same}), ${how}: ${result} after ${Math.round(performance.now() - start)} ms`);
        other.close();
      }
    }
  },

  /** A link to a copy that somebody uploaded. */
  async hosted(width) {
    const page = await open(width, '#/demo');
    await until('the archive', () => page.win.document.querySelector('.viewer'));
    await page.press('.topbar button', /Share/);
    const field = page.win.document.querySelector('input[aria-label="Address of the uploaded copy"]');
    field.value = ask.get('hosted') || new URL('../web/sample/demo-archive.json', location.href).href;
    field.dispatchEvent(new page.win.Event('input', { bubbles: true }));
    await page.press('button', /Make link/);
    const link = await until('the link', () => [...page.win.document.querySelectorAll('.modal-overlay input, .modal-overlay textarea')].map((n) => n.value).find((v) => /src=/.test(v)));
    page.close();
    const other = await open(width, link.slice(link.indexOf('#')));
    await until('the archive', () => other.win.document.querySelector('.viewer'));
    say(`  a link to ${field.value}: opens, ${things(other)}`);
    other.close();
  }
};

for (const width of widths) {
  for (const [name, check] of Object.entries(checks)) {
    if (only && !only.includes(name)) continue;
    say(`${name}, ${width} wide`);
    try { await check(width); } catch (err) { say(`  STOPPED: ${err.message}`); }
  }
}
say('done');
