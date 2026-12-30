/**
 * Shows the real app in frames as wide as phones and measures each one: is the
 * page wider than the screen, what sticks out, what is too small for a finger,
 * what catches a scrolling finger, which fields make an iPhone zoom.
 *
 * Open testing/phone.html?scene=home,course&widths=360,412&data=long. `app` can point to another
 * copy of the app on the same site, to compare before and after. Made-up data.
 */
import { importFile } from '../web/src/archive/importer.js';
import { exportZip } from '../web/src/archive/exporter.js';
import { install } from './fake-classroom.js';

const ask = new URLSearchParams(location.search);
const scenes = (ask.get('scene') || 'home').split(',');
const height = Number(ask.get('height')) || 740;
const widths = (ask.get('widths') || '360,390,412').split(',').map(Number);
const app = ask.get('app') || '../web/index.html';
const wait = (ms) => new Promise((done) => { setTimeout(done, ms); });

/** A long year in one class: long names, Hebrew, files of every state. */
export function longArchive() {
  const files = new Map();
  const file = (path, type, body) => { files.set(path, { blob: new Blob([body], { type }) }); return path; };
  const picture = '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect width="1600" height="900" fill="#cde"/><circle cx="800" cy="450" r="300" fill="#47a"/></svg>';
  const attachment = (id, k) => [
    { id: `${id}-a`, filename: `תמונה מהשיעור ${k}.svg`, mime_type: 'image/svg+xml', provider: 'drive', status: 'complete', source_url: 'https://drive.example/a', local_path: file(`c/${id}-a.svg`, 'image/svg+xml', picture), bytes: picture.length },
    { id: `${id}-b`, filename: `A_very_long_file_name_without_any_spaces_that_a_teacher_really_uploads_${k}_final_FINAL_v2.txt`, mime_type: 'text/plain', provider: 'drive', status: 'complete', source_url: 'https://drive.example/b', local_path: file(`c/${id}-b.txt`, 'text/plain', `Line of text\n`.repeat(400)), bytes: 5200 },
    { id: `${id}-c`, filename: 'דף עבודה בלי הרשאה.pdf', mime_type: 'application/pdf', provider: 'drive', status: 'failed', source_url: 'https://drive.example/c', reason: 'The owner does not let people with view access download this file.', help: 'Ask the teacher to allow downloading, then try again.' },
    { id: `${id}-d`, filename: 'https://www.example.com/a/really/long/address/that/never/ends?with=many&questions=too', provider: 'link', status: 'link_only', source_url: 'https://www.example.com/' }
  ].slice(0, 1 + (k % 4));
  const course = (n) => ({
    id: `c${n}`, name: n === 0 ? 'מתמטיקה 5 יחידות, כיתה י״ב 3, שנת הלימודים תשפ״ו, קבוצה של יום ראשון' : n === 1 ? 'Pneumonoultramicroscopicsilicovolcanoconiosis' : `Class ${n}`,
    teacher: n % 3 ? 'A teacher with quite a long double-barrelled name' : 'מורה לדוגמה', section: 'Period 2', room: 'S-14', created_at: '2025-09-01T08:00:00.000Z',
    description: 'A made-up class. '.repeat(n ? 1 : 12),
    topics: Array.from({ length: n ? 2 : 8 }, (_, t) => ({
      id: `c${n}t${t}`, title: t === 1 ? 'Unit_with_a_title_that_has_no_place_to_break_whatsoever_2026' : `נושא ${t + 1}`,
      materials: Array.from({ length: n ? 3 : 15 }, (_, m) => ({
        id: `c${n}t${t}m${m}`, title: m % 4 === 1 ? 'https://docs.example.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit' : `שיעור ${m + 1}: סיכום ותרגול`,
        type: ['material', 'assignment', 'quiz', 'announcement'][m % 4], due_date: m % 4 === 1 ? '2026-01-10T20:00:00.000Z' : null, max_points: m % 4 === 1 ? 100 : null,
        description: 'קראו את הפרק לפני יום חמישי. '.repeat(1 + (m % 5) * 6), source_url: 'https://classroom.google.com/c/made-up', attachments: attachment(`c${n}t${t}m${m}`, m)
      }))
    }))
  });
  return { archive: { format: 'classroom-archive', version: 1, meta: { title: 'Made-up year', source: 'test' }, graph: { generated_at: '2026-06-14T10:00:00.000Z', courses: Array.from({ length: 9 }, (_, n) => course(n)) } }, files };
}

async function longZip() {
  const { archive, files } = longArchive();
  const loaded = await importFile(new Blob([JSON.stringify(archive)], { type: 'application/json' }));
  return exportZip(loaded.archive, files);
}

const isShown = (node) => node.getClientRects().length > 0 && node.ownerDocument.defaultView.getComputedStyle(node).visibility !== 'hidden';
const nameOf = (node) => `${node.tagName.toLowerCase()}${node.className && typeof node.className === 'string' ? `.${node.className.trim().replace(/\s+/g, '.')}` : ''}`;

function measure(win) {
  const doc = win.document;
  const wide = doc.documentElement.clientWidth;
  const all = [...doc.body.querySelectorAll('*')].filter((n) => !n.closest('svg') || n.tagName === 'svg').filter(isShown);
  const clips = (n) => { for (let p = n.parentElement; p && p !== doc.body; p = p.parentElement) if (win.getComputedStyle(p).overflowX !== 'visible') return p; return null; };
  const uniq = (list) => [...new Set(list)].slice(0, 6).join(', ');
  const count = (list) => { const m = new Map(); list.forEach((x) => m.set(x, (m.get(x) || 0) + 1)); return [...m].slice(0, 12).map(([x, n]) => (n > 1 ? `${x} ×${n}` : x)).join(', '); };
  const out = all.filter((n) => { const r = n.getBoundingClientRect(); return r.width && (r.right > wide + 1 || r.left < -1) && !clips(n); }).map(nameOf);
  const sideways = all.filter((n) => n.scrollWidth > n.clientWidth + 1 && ['auto', 'scroll'].includes(win.getComputedStyle(n).overflowX) && n.clientWidth).map((n) => `${nameOf(n)} (${n.scrollWidth} in ${n.clientWidth})`);
  const boxes = all.filter((n) => n.scrollHeight > n.clientHeight + 1 && ['auto', 'scroll'].includes(win.getComputedStyle(n).overflowY) && n.clientHeight).map(nameOf);
  // A finger 44 px wide: does it still hit this control half that far from the middle?
  const small = all.filter((n) => n.matches('button, a[href], select, summary, input, .course-item, .topic-head, .ci-toggle, .course-picker-item, .url-fallback-toggle, [role=button]')).filter((n) => {
    const r = n.getBoundingClientRect(); const x = r.left + r.width / 2; const y = r.top + r.height / 2;
    if (y < 24 || y > win.innerHeight - 24 || x < 1 || x > wide - 1) return false;
    const mid = doc.elementFromPoint(x, y);
    if (!mid || !(n.contains(mid) || mid.contains(n))) return false;
    const hit = (dx, dy) => { const h = doc.elementFromPoint(Math.min(wide - 1, Math.max(0, x + dx)), y + dy); return h && (n.contains(h) || h.closest('label')?.contains(n)); };
    return !(hit(0, -21) && hit(0, 21) && hit(-21, 0) && hit(21, 0));
  }).map((n) => nameOf(n));
  const fields = all.filter((n) => n.matches('input:not([type=checkbox]):not([type=file]), select, textarea') && parseFloat(win.getComputedStyle(n).fontSize) < 16).map(nameOf);
  return [
    `screen ${wide}, page ${doc.documentElement.scrollWidth} wide and ${doc.documentElement.scrollHeight} high`,
    out.length && `STICKS OUT: ${uniq(out)}`, sideways.length && `moves sideways inside: ${uniq(sideways)}`, boxes.length && `scrolls inside the page: ${count(boxes)}`,
    small.length && `TOO SMALL for a finger: ${count(small)}`, fields.length && `ZOOMS: ${uniq(fields)}`
  ].filter(Boolean).join(' | ');
}

const click = async (win, ...selectors) => {
  for (const [selector, text] of selectors) {
    const node = [...win.document.querySelectorAll(selector)].find((n) => isShown(n) && (!text || text.test(n.textContent + (n.title || ''))));
    if (node) { node.click(); await wait(350); return node; }
  }
  throw new Error(`Nothing to press: ${selectors.map(String).join(' or ')}`);
};

const openCourse = (win) => click(win, ['.course-card'], ['.course-item', /מתמטיקה|Biology/]);
const steps = {
  landing: null, home: () => {},
  course: openCourse,
  scrolled: async (win) => { await openCourse(win); win.scrollTo(0, 1500); await wait(200); },
  topic: async (win) => { await openCourse(win); const s = win.document.querySelector('.topic-select'); if (!s) return; s.selectedIndex = 2; s.dispatchEvent(new win.Event('change')); await wait(200); },
  search: async (win) => { const i = win.document.querySelector('input[type=search]'); i.value = '12'; i.dispatchEvent(new win.Event('input')); await wait(300); },
  filter: (win) => click(win, ['.chip', /^Assignment$/]),
  picture: async (win) => { await openCourse(win); await click(win, ['.attach', /תמונה|video/]); },
  text: async (win) => { await openCourse(win); await click(win, ['.attach', /very_long/]); },
  failed: async (win) => { await openCourse(win); await click(win, ['.attach', /בלי הרשאה/]); },
  export: (win) => click(win, ['.topbar button', /Export/]),
  share: async (win) => { await click(win, ['.topbar button', /Share/]); await wait(500); },
  report: async (win) => { for (const d of win.document.querySelectorAll('details')) d.open = true; await wait(200); },
  more: async (win, say) => { await openCourse(win); const b = await click(win, ['.show-more']); say(`button says ${b.textContent}`); win.scrollTo(0, 700); await wait(200); },
  scrape: null,
  url: async (win) => { await click(win, ['.url-fallback-toggle']); win.scrollTo(0, 400); await wait(400); },
  /** Signed in to the made-up Google: the list of classes to choose from, then a whole run with its report. */
  choose: async (win) => {
    install({ target: win });
    win.google = { accounts: { oauth2: { initTokenClient: (c) => ({ requestAccessToken: () => setTimeout(() => c.callback({ access_token: 'token-1', expires_in: 3600, scope: c.scope }), 50) }), revoke() {} } } };
    const id = win.document.querySelector('.field input'); id.value = 'made-up-test.apps.googleusercontent.com';
    for (const type of ['input', 'change']) id.dispatchEvent(new win.Event(type, { bubbles: true }));
    await click(win, ['button', /Sign in with Google/]); await wait(1500);
    await click(win, ['.course-picker-trigger']); win.scrollTo(0, 420); await wait(300);
  },
  run: async (win) => {
    await steps.choose(win);
    await click(win, ['.course-picker-trigger']); await click(win, ['button', /Start archiving/]);
    for (let n = 0; n < 900 && !/Open and save it/.test(win.document.body.textContent); n += 1) await wait(100);
    win.scrollTo(0, win.document.documentElement.scrollHeight); await wait(200);
  },
  /** Turned to a wide page and back: the same class, and one Back still leads to the list. */
  turn: async (win, say) => {
    const { style } = win.frameElement; const narrow = style.width;
    const seen = () => `${win.document.querySelectorAll('.course-hero h1').length} open, sidebar ${win.document.querySelector('.sidebar').getClientRects().length ? 'shown' : 'hidden'}`;
    await openCourse(win); style.width = '1000px'; await wait(300); say(`wide: ${seen()}`);
    await click(win, ['.course-item', /All courses/]); say(`all: ${seen()}`);
    await click(win, ['.course-item', /Class 3|Computer/]); say(`picked: ${seen()}`);
    style.width = narrow; await wait(300); say(`narrow: ${seen()}`);
    win.history.back(); await wait(400); say(`Back: ${win.document.querySelectorAll('.course-card').length} classes, address ${win.location.hash}`);
  },
  /** Back from a class, then from a file: is the place on the page still the same? */
  back: async (win, say) => {
    win.scrollTo(0, 240); await wait(100);
    const list = Math.round(win.scrollY);
    await openCourse(win); const top = Math.round(win.scrollY);
    win.scrollTo(0, 2000); await wait(100);
    await click(win, ['.attach', /תמונה|pdf/]);
    win.history.back(); await wait(500);
    const closed = !win.document.querySelector('.modal-overlay'); const kept = Math.round(win.scrollY);
    win.history.back(); await wait(500);
    say(`class opened at ${top}; Back closed the file: ${closed}, page still at ${kept} of 2000; Back again: ${win.document.querySelectorAll('.course-card').length} classes at ${Math.round(win.scrollY)} of ${list}, address ${win.location.hash}`);
    await openCourse(win); await click(win, ['.back-btn']); await wait(300);
    say(`the arrow: ${win.document.querySelectorAll('.course-card').length} classes at ${Math.round(win.scrollY)}, history layer ${win.history.state?.layer || 0}`);
  }
};

async function show(scene, width, zip) {
  const frame = document.createElement('iframe');
  frame.style.width = `${width}px`; frame.style.height = `${height}px`;
  const wizard = ['scrape', 'url', 'choose', 'run'].includes(scene);
  const start = scene === 'landing' ? '#/' : wizard ? '#/scrape' : zip ? '#/' : '#/demo';
  frame.src = app + start;
  await new Promise((done) => { frame.onload = done; document.getElementById('phones').append(frame); });
  const win = frame.contentWindow;
  // A phone's scroll bar lies over the page and takes no room.
  win.document.head.append(Object.assign(win.document.createElement('style'), { textContent: '::-webkit-scrollbar{display:none}' }));
  await wait(600);
  if (zip && steps[scene] && start === '#/') {
    const input = win.document.querySelector('.dropzone input');
    const drop = new win.DataTransfer();
    // Cut short, so that the report has something to say.
    drop.items.add(new win.File([scene === 'report' ? zip.slice(0, Math.floor(zip.size * 0.6)) : zip], 'made-up.zip', { type: 'application/zip' }));
    input.files = drop.files;
    input.dispatchEvent(new win.Event('change', { bubbles: true }));
  }
  if (steps[scene] && !wizard) for (let n = 0; n < 60 && !win.document.querySelector('.viewer'); n += 1) await wait(100);
  await wait(200);
  const said = [];
  try { await steps[scene]?.(win, (text) => said.push(text)); } catch (err) { said.push(`STOPPED: ${err.message}`); }
  return `${scene}: ${[measure(win), ...said].join(' | ')}`;
}

if (document.getElementById('phones')) await main();

async function main() {
  const zip = ask.get('data') === 'long' ? await longZip() : null;
  const lines = [];
  for (const scene of scenes) for (const width of widths) lines.push(await show(scene, width, zip));
  document.getElementById('out').textContent = lines.join('\n');
}
