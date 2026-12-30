/** The real pages, clicked through in a made-up browser (testing/fake-dom.js) with a made-up Google. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { File } from 'node:buffer';

import { installPage } from '../testing/fake-dom.js';
import { importFile } from '../web/src/archive/importer.js';

const answerJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refused = (status) => answerJson({ error: { code: status, errors: [{ reason: status === 503 ? 'backendError' : 'notFound' }] } }, status);

/** Two classes, each with one assignment and one text file. Whoever signs in with token X is person X. */
function school(google) {
  return async (input, init = {}) => {
    const url = new URL(String(input));
    const who = new Headers(init.headers).get('authorization')?.replace('Bearer ', '');
    google.log.push(`${who} ${url.pathname}`);
    if (google.slow) await new Promise((resolve, reject) => { const t = setTimeout(resolve, google.slow); init.signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }); });
    const own = google.answer?.(url);
    if (own) return own;
    const [, , , id, list] = url.pathname.split('/');
    if (url.pathname.endsWith('/userProfiles/me')) return answerJson({ id: `id-${who}`, name: { fullName: who } });
    if (url.pathname === '/v1/courses') return answerJson({ courses: ['Alpha', 'Beta'].map((name) => ({ id: name, name, ownerId: 't' })) });
    if (list === 'courseWork' && !url.pathname.includes('/-/')) {
      return answerJson(url.pathname.endsWith('/courseWork') ? { courseWork: [{ id: 'w', title: `Work of ${id}`, workType: 'ASSIGNMENT', materials: [{ driveFile: { driveFile: { id: `file-${id}`, title: 'a.txt' } } }] }] } : {});
    }
    if (url.pathname.startsWith('/drive/v3/files/')) return url.searchParams.get('alt') ? new Response('hello') : answerJson({ id: id || 'f', name: 'a.txt', mimeType: 'text/plain', modifiedTime: 'day-1' });
    return answerJson({});
  };
}

let copies = 0;
async function open(use, device) {
  const page = installPage(device);
  const google = { log: [], slow: 0, answer: null };
  const realFetch = globalThis.fetch;
  globalThis.fetch = school(google);
  page.store.set('ca-client-id', 'client');
  try {
    copies += 1;
    const { startApp } = await import(`../web/src/ui/app.js?copy=${copies}`); // A page of its own for every test.
    startApp(page.root);
    page.go = async (hash) => { globalThis.location.hash = hash; await page.pause(20); };
    page.signIn = async (token = 'A') => {
      page.nextSignIn.push({ access_token: token });
      page.button(/Sign in/).click();
      await page.until(() => /Connected as/.test(page.text()) && google.log.includes(`${token} /v1/courses`));
      await page.pause(20);
    };
    page.finish = () => page.until(() => page.button(/Open and save it/));
    page.choose = async (name) => {
      const trigger = page.root.querySelector('.course-picker-trigger');
      trigger.click();
      for (const item of page.root.all((e) => e.classList.contains('course-picker-item'))) {
        if (item.textContent.includes(name) !== item.classList.contains('checked')) item.click();
      }
      trigger.click();
    };
    await page.go('#/scrape');
    await use(page, google);
  } finally {
    globalThis.fetch = async () => refused(404); // Whatever a failed test left running ends at once.
    await page.pause(50);
    globalThis.fetch = realFetch;
    page.restore();
  }
}

test('archive, open, save: the saved .zip opens whole, and closing it then asks nothing', () => open(async (page) => {
  await page.signIn();
  page.button(/Start archiving/).click();
  await page.finish();
  assert.match(page.text(), /Everything Google returned is in this archive/);
  page.button(/Open and save it/).click();
  await page.until(() => /Work of/.test(page.text()));
  page.button(/^Export/).click();
  page.button(/^Download \.zip/).click();
  await page.until(() => page.saved.length);
  const loaded = await importFile(new File([page.saved[0]], 'x.zip'));
  assert.deepEqual([loaded.integrity.complete, loaded.files.size], [true, 2]);
  await page.go('#/');
  assert.deepEqual(page.questions, []);
}));

test('an archive that was not saved is never dropped without a question', () => open(async (page) => {
  await page.signIn();
  page.button(/Start archiving/).click();
  await page.finish();
  page.answers.push(false);
  await page.go('#/');
  assert.equal(page.questions.length, 1);
  assert.ok(page.button(/Open and save it/), 'the page is still there');
  page.button(/Open and save it/).click();
  await page.until(() => /Work of/.test(page.text()));
  page.answers.push(false);
  await page.go('#/scrape');
  assert.ok(page.button(/^Export/));
  await page.go('#/');
  assert.equal(page.questions.length, 3);
  assert.ok(page.button(/Archive my Classroom/));
}));

test('a new archive replaces an unsaved one only after a yes', () => open(async (page) => {
  await page.signIn();
  await page.choose('Alpha');
  page.button(/Start archiving/).click();
  await page.finish();
  await page.choose('Beta');
  page.answers.push(false);
  page.button(/Run again/).click();
  await page.pause(20);
  assert.match(page.questions[0], /was not saved/);
  page.button(/Open and save it/).click();
  await page.until(() => /Work of Alpha/.test(page.text()));
  assert.doesNotMatch(page.text(), /Work of Beta/);
}));

test('a retry that fails leaves the finished archive within reach', () => open(async (page, google) => {
  google.answer = (url) => (url.pathname === '/drive/v3/files/file-Alpha' ? refused(404) : null);
  await page.signIn();
  page.button(/Start archiving/).click();
  await page.finish();
  google.answer = () => refused(404);
  page.button(/Try the 1 failed again/).click();
  await page.until(() => page.button(/^Try again/));
  assert.ok(page.button(/Open and save it/));
  assert.deepEqual(page.questions, []);
}));

test('Stop, leave, and nothing of the left page speaks up later', () => open(async (page, google) => {
  await page.signIn();
  google.slow = 20;
  page.button(/Start archiving/).click();
  await page.until(() => /Reading “Beta”/.test(page.text()));
  page.button(/^Stop/).click();
  await page.until(() => page.button(/^Continue$/));
  page.answers.push(false);
  await page.go('#/');
  assert.match(page.questions[0], /not finished/);
  page.button(/^Continue$/).click();
  await page.pause(30);
  await page.go('#/'); // Yes: leave a run that is still going.
  await page.pause(100);
  assert.equal(page.questions.length, 2);
  const input = page.root.all((e) => e.attributes.type === 'file')[0];
  const old = new File([JSON.stringify({ courses: [{ id: 'o', name: 'Old class', topics: [] }] })], 'old.json');
  await input.fire('change', { target: { files: [old], value: '' } });
  await page.until(() => /Old class/.test(page.text()) && page.button(/^Export/));
  assert.equal(page.questions.length, 2);
}));

test('a run cannot start while a sign-in window is open', () => open(async (page) => {
  page.nextSignIn.push({ access_token: 'A', scope: 'only-one' });
  page.button(/Sign in/).click();
  await page.until(() => page.button(/Sign in again/));
  await page.pause(20);
  assert.equal(page.button(/Start archiving/).disabled, false);
  page.button(/Sign in again/).click();
  await page.pause(20);
  assert.equal(page.button(/Start archiving/).disabled, true);
  page.answerSignIn({ access_token: 'B' });
  await page.until(() => /Connected as B/.test(page.text()));
  await page.pause(20);
  page.button(/Start archiving/).click();
  assert.equal(page.button(/Sign(ed)? in/).disabled, true);
  await page.finish();
}));

test('a mistyped Client ID can be corrected, and only one that worked is remembered', () => open(async (page) => {
  const field = () => page.root.all((e) => /googleusercontent/.test(e.attributes.placeholder || ''))[0];
  const type = (value) => { field().value = value; return field().fire('input'); };
  await type('wrong');
  page.nextSignIn.push({ error: 'popup_closed' });
  page.button(/Sign in/).click();
  await page.until(() => page.button(/Sign in with Google/));
  assert.equal(page.store.get('ca-client-id'), 'client');
  await type('right');
  await page.signIn();
  assert.deepEqual(page.signIns, ['wrong', 'right']);
  assert.equal(page.store.get('ca-client-id'), 'right');
}));

test('a wrong earlier .zip can be chosen again, also after the hour is over', () => open(async (page) => {
  await page.signIn();
  const now = Date.now;
  try {
    Date.now = () => now() + 3_700_000;
    const input = page.root.all((e) => e.attributes.type === 'file')[0];
    await input.fire('change', { target: { files: [new File(['nope'], 'x.zip')], value: '' } });
    assert.match(page.text(), /That archive cannot be used/);
    assert.ok(page.button(/Continue from it/));
    assert.equal(page.button(/Start archiving/).disabled, false);
    page.nextSignIn.push({ access_token: 'A' });
    page.button(/Start archiving/).click();
    await page.finish();
  } finally {
    Date.now = now;
  }
}));

test('signing in as somebody else does not replace the first person’s unsaved archive without a question', () => open(async (page, google) => {
  google.answer = (url) => (url.pathname === '/drive/v3/files/file-Alpha' ? refused(404) : null);
  page.nextSignIn.push({ access_token: 'A', scope: 'only-one' });
  page.button(/Sign in/).click();
  await page.until(() => page.button(/Sign in again/));
  await page.pause(20);
  page.button(/Start archiving/).click();
  await page.finish();
  page.nextSignIn.push({ access_token: 'B' });
  page.button(/Sign in again/).click();
  await page.until(() => /Connected as B/.test(page.text()));
  await page.pause(20);
  page.answers.push(false);
  page.button(/Try the 1 failed again/).click();
  await page.pause(20);
  assert.match(page.questions[0], /was not saved/);
}));

test('an archive that opens too late does not cover the page the person went on to', () => open(async (page) => {
  for (const [name, content] of [['late.zip', 'broken'], ['late.json', JSON.stringify({ courses: [{ id: 'o', name: 'Late class', topics: [] }] })]]) {
    await page.go('#/');
    const input = page.root.all((e) => e.attributes.type === 'file')[0];
    const file = new File([content], name);
    const slow = { name, size: file.size, text: async () => { await page.pause(60); return file.text(); }, slice: (...a) => ({ arrayBuffer: async () => { await page.pause(60); return file.slice(...a).arrayBuffer(); } }) };
    const opening = input.fire('change', { target: { files: [slow], value: '' } });
    await page.go('#/scrape');
    await opening;
    await page.pause(150);
    assert.match(page.text(), /Three quick steps/, name);
    assert.equal(page.button(/^Export/), undefined, name);
  }
}));

test('signing in again keeps the chosen class for the same person, and clears it for another', () => open(async (page, google) => {
  page.nextSignIn.push({ access_token: 'A', scope: 'only-one' });
  page.button(/Sign in/).click();
  await page.until(() => /All courses/.test(page.text()));
  await page.choose('Beta');
  for (const [token, chosen] of [['A', '1 of 2 selected'], ['B', 'All courses (2)']]) {
    page.nextSignIn.push({ access_token: token, scope: 'only-one' });
    page.button(/Sign in again/).click();
    await page.until(() => new RegExp(`Connected as ${token}|permissions were left`).test(page.text()) && page.button(/Sign in again/)?.disabled === false);
    await page.until(() => !/Loading courses/.test(page.text()));
    await page.pause(20);
    assert.equal(page.root.querySelector('.course-picker-trigger').textContent, chosen);
  }
  // Also when the other person's list could not be read the first time.
  await page.choose('Beta');
  google.answer = (url) => (url.pathname === '/v1/courses' ? refused(404) : null);
  const signIn = async () => {
    page.nextSignIn.push({ access_token: 'C', scope: 'only-one' });
    page.button(/Sign in again/).click();
    await page.pause(20);
    await page.until(() => !/Loading courses/.test(page.text()));
    await page.pause(20);
  };
  await signIn();
  assert.match(page.text(), /courses could not be read/);
  google.answer = null;
  await signIn();
  assert.equal(page.root.querySelector('.course-picker-trigger').textContent, 'All courses (2)');
}));

const onScreen = (page, name) => page.root.all((e) => e.classList.contains(name));
const archiveBoth = async (page) => {
  await page.signIn();
  await page.choose('');
  await page.button(/Start archiving/).click();
  await page.finish();
  page.button(/Open and save it/).click();
  await page.until(() => /Alpha/.test(page.text()) && onScreen(page, 'viewer').length === 1);
};
const back = async (page) => { globalThis.history.back(); await page.pause(20); };

test('on a phone: the classes first, then one class, and Back goes one step at a time', () => open(async (page) => {
  await page.signIn();
  await page.choose('');
  await page.button(/Start archiving/).click();
  await page.finish();
  page.button(/Open and save it/).click();
  await page.until(() => onScreen(page, 'course-card').length === 2);
  assert.equal(onScreen(page, 'material').length, 0, 'the list shows classes, not their items');

  page.button(/Beta/).click();
  assert.match(page.text(), /Work of Beta/);
  assert.doesNotMatch(page.text(), /Work of Alpha/);
  onScreen(page, 'attach')[0].click();
  assert.ok(page.body.querySelector('.modal'), 'the file is open');

  await back(page);
  assert.equal(page.body.querySelector('.modal'), null, 'Back closes the file');
  assert.match(page.text(), /Work of Beta/, 'and the class stays');
  await back(page);
  assert.equal(onScreen(page, 'course-card').length, 2, 'Back again: the classes');
  assert.deepEqual(page.questions, [], 'nothing was left, so nothing was asked');

  page.button(/Alpha/).click();
  onScreen(page, 'back-btn')[0].click();
  await page.pause(20);
  assert.equal(onScreen(page, 'course-card').length, 2, 'the arrow does the same');
  page.answers.push(false);
  await back(page);
  assert.equal(page.questions.length, 1, 'one more Back would lose the archive, so it asks');
  assert.equal(onScreen(page, 'course-card').length, 2);
}, { phone: true }));

test('on a phone: a search looks in every class, and a file closed by its own button leaves Back as it was', () => open(async (page) => {
  await page.signIn();
  await page.choose('');
  await page.button(/Start archiving/).click();
  await page.finish();
  page.button(/Open and save it/).click();
  await page.until(() => onScreen(page, 'course-card').length === 2);
  const search = page.root.all((e) => e.getAttribute('type') === 'search')[0];
  search.value = 'work of';
  await search.fire('input');
  assert.match(page.text(), /Work of Alpha.*Work of Beta/s);
  search.value = '';
  await search.fire('input');

  page.button(/Alpha/).click();
  onScreen(page, 'attach')[0].click();
  page.body.all((e) => e.classList.contains('modal-close'))[0].click();
  await page.pause(20);
  assert.equal(page.body.querySelector('.modal'), null);
  assert.match(page.text(), /Work of Alpha/, 'the class is still open');
  await back(page);
  assert.equal(onScreen(page, 'course-card').length, 2, 'one Back leads to the classes');
}, { phone: true }));

test('on a computer: every class and item on one page, as before', () => open(async (page) => {
  await page.signIn();
  await page.choose('');
  await page.button(/Start archiving/).click();
  await page.finish();
  page.button(/Open and save it/).click();
  await page.until(() => /Work of Alpha.*Work of Beta/s.test(page.text()));
  assert.equal(onScreen(page, 'course-card').length, 0);
}));

test('on a phone: a search made inside a class ends with it, and the logo with Cancel leaves the class open', () => open(async (page) => {
  await page.signIn();
  await page.choose('');
  await page.button(/Start archiving/).click();
  await page.finish();
  page.button(/Open and save it/).click();
  await page.until(() => onScreen(page, 'course-card').length === 2);

  page.button(/Alpha/).click();
  const search = page.root.all((e) => e.getAttribute('type') === 'search')[0];
  search.value = 'nothing like this';
  await search.fire('input');
  page.button(/^Assignment$/).click();
  assert.match(page.text(), /No matching items/);
  await back(page);
  assert.equal(onScreen(page, 'course-card').length, 2, 'the whole list is back');
  assert.equal(search.value, '');
  assert.equal(page.button(/^Assignment$/).classList.contains('active'), false);

  page.button(/Beta/).click();
  page.answers.push(false);
  onScreen(page, 'brand')[0].click();
  await page.pause(20);
  assert.equal(page.questions.length, 1);
  assert.match(page.text(), /Work of Beta/, 'still in the same class');
}, { phone: true }));

test('a link to an archive: Back leaves it instead of opening it again, and its address stays for a reload', () => open(async (page, google) => {
  google.answer = (url) => url.hostname === 'files.example' && answerJson({ courses: [{ id: 'c', name: 'Linked class', topics: [{ id: 't', title: 'T', materials: [{ id: 'm', title: 'Linked item', type: 'material', attachments: [], submissions: [{ state: 'TURNED_IN', answer: ['one', 'two'] }] }] }] }] });
  await page.go('#/');
  await page.go('#/view?src=https%3A%2F%2Ffiles.example%2Fa.json');
  await page.until(() => /Linked class/.test(page.text()));
  assert.match(page.hash, /src=/);
  const asked = google.log.length;
  await back(page);
  assert.match(page.text(), /Open an archive/);
  assert.equal(google.log.length, asked, 'nothing was loaded again');
}, { phone: true }));

test('on a phone: Back ends a search over all classes, and only then leaves', () => open(async (page) => {
  await archiveBoth(page);
  const search = page.root.all((e) => e.getAttribute('type') === 'search')[0];
  for (const text of ['w', 'work of beta']) { search.value = text; await search.fire('input'); }
  onScreen(page, 'attach')[0].click();
  await back(page);
  assert.equal(page.body.querySelector('.modal'), null);
  assert.equal(search.value, 'work of beta', 'the file closed, the search stays');
  await back(page);
  assert.equal(onScreen(page, 'course-card').length, 2);
  assert.equal(search.value, '');
  assert.deepEqual(page.questions, []);

  search.value = 'x';
  await search.fire('input');
  search.value = '';
  await search.fire('input');
  page.answers.push(false);
  await back(page);
  await page.pause(20);
  assert.equal(page.questions.length, 1, 'emptied by hand: the next Back means the page, not nothing');
}, { phone: true }));

test('turned to a phone while a file is open: Back closes the file, then the class', () => open(async (page) => {
  await archiveBoth(page);
  onScreen(page, 'course-item').find((e) => /Beta/.test(e.textContent)).click();
  onScreen(page, 'attach')[0].click();
  page.turn(true);
  assert.ok(page.body.querySelector('.modal'));
  await back(page);
  assert.equal(page.body.querySelector('.modal'), null);
  assert.match(page.text(), /Work of Beta/);
  await back(page);
  assert.equal(onScreen(page, 'course-card').length, 2);
  assert.deepEqual(page.questions, []);
}));

test('Cancel is asked once, also when Back leads to a class that was open before', () => open(async (page) => {
  await archiveBoth(page);
  page.button(/Alpha/).click();
  page.button(/Export/).click();
  page.answers.push(true);
  await page.go('#/scrape');
  await page.signIn();
  await page.button(/Start archiving/).click();
  await page.finish();
  page.questions.length = 0;
  page.answers.push(false, false, false, false);
  await back(page);
  await page.pause(100);
  assert.equal(page.questions.length, 1);
  assert.match(page.text(), /Open and save it/, 'the new archive is still here');
}, { phone: true }));

