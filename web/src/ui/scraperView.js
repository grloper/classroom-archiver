import { el, clear, mount, icon } from '../util/dom.js';
import { toast } from './toast.js';
import { config } from '../../config.js';
import { GoogleSession, parseClassroomUrl } from '../scraper/googleAuth.js';
import { scrapeClassroom, createCache, cacheFromArchive } from '../scraper/scrapeEngine.js';
import { assembleArchive } from '../archive/format.js';
import { retryableCount, summarize } from '../archive/report.js';
import { LoadedArchive, importFile } from '../archive/importer.js';
import { renderReport } from './reportPanel.js';
import { createCoursePicker } from './coursePicker.js';
import { listCourses } from '../scraper/classroomApi.js';
import { explain } from '../scraper/reasons.js';

const CLIENT_ID_KEY = 'ca-client-id';

/**
 * The scraping wizard. `handlers.onComplete(loaded)` hands the finished archive
 * to the app for viewing. Everything runs client-side against Google's APIs.
 */
export function renderScraper(handlers) {
  const storedClientId = localStorage.getItem(CLIENT_ID_KEY) || '';
  const session = new GoogleSession(config.google.clientId || storedClientId);
  let running = false;
  let busyElsewhere = false; // Signing in, or checking an earlier .zip: a run must not start in between.
  let cache = createCache(); // What is already here, so trying again repeats only what failed.
  let stopper = null;
  let finished = false;
  let lastChoice = null;
  let unknownRuns = 0;

  const root = el('div', { class: 'wizard' });

  const accountLine = el('div', { class: 'small muted' });
  const signInBtn = el('button', { class: 'btn primary', onClick: doSignIn }, [icon('google', { size: 17 }), 'Sign in with Google']);
  const clientIdField = clientIdInput(session);

  const picker = createCoursePicker();
  const urlField = el('input', { type: 'url', placeholder: 'https://classroom.google.com/c/…' });
  const urlContent = el('div', { class: 'url-fallback-content' }, urlField);
  const urlToggle = el('div', { 
    class: 'url-fallback-toggle', 
    onClick: () => urlContent.classList.toggle('visible')
  }, 'Or paste a Classroom URL instead');

  const driveCheck = el('input', { type: 'checkbox', checked: true });
  const runBtn = el('button', { class: 'btn success block', disabled: true, onClick: () => doRun({ fresh: finished }) }, [icon('download', { size: 17 }), 'Start archiving']);

  const logEl = el('div', { class: 'log', style: { display: 'none' } });
  const progressWrap = el('div', { class: 'progress', style: { display: 'none' } }, el('div', { class: 'bar' }));
  const stopBtn = el('button', { class: 'btn', style: { display: 'none', marginTop: '10px' }, onClick: () => stopper?.abort() }, [icon('x', { size: 16 }), 'Stop']);
  const clickBox = el('div', { style: { display: 'none', marginTop: '12px' } });
  const previousInput = el('input', { type: 'file', accept: '.zip,application/zip', style: { display: 'none' }, onChange: usePrevious });
  const previousLine = el('div', { class: 'small muted', style: { marginTop: '12px' } });
  const offerPrevious = (problem = '') => mount(previousLine, [
    problem, 'Have an earlier .zip of these classes? ',
    el('button', { class: 'link-btn', onClick: () => previousInput.click() }, 'Continue from it'),
    ' and files that did not change are not downloaded again. Use only one that you made yourself.', previousInput
  ]);
  offerPrevious();
  const resultActions = el('div', { style: { display: 'none', marginTop: '14px' } });

  const step1 = step(1, 'Connect your Google account', 'Sign in so the app can read your Classroom. Read-only — it can never change or post anything.', [
    config.google.clientId ? null : clientIdField,
    el('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } }, [signInBtn, accountLine])
  ].filter(Boolean));

  const step2 = step(2, 'Choose what to archive', 'Select specific courses or archive everything at once.', [
    el('div', { class: 'field' }, [
      el('label', {}, 'Courses'),
      picker.root,
      urlToggle,
      urlContent
    ]),
    el('label', { class: 'check', style: { marginTop: '16px' } }, [driveCheck, 'Download attached Drive files (Docs, PDFs, images…) into the archive']),
    previousLine
  ]);

  const step3 = step(3, 'Create the archive', 'This reads your courses and packages them. Larger classes with many files take longer.', [
    runBtn, clickBox, progressWrap, stopBtn, logEl, resultActions
  ]);

  updateStepStates();

  mount(root, [
    el('h1', {}, 'Archive my Classroom'),
    el('div', { class: 'sub' }, 'Three quick steps. Your data is processed entirely in your browser.'),
    session.isConfigured ? null : setupNotice(),
    step1, step2, step3,
    el('button', { class: 'btn ghost', style: { marginTop: '18px' }, onClick: () => location.hash = '#/' }, [icon('chevron', { size: 16 }), 'Back'])
  ].filter(Boolean));

  function updateStepStates() {
    step1.classList.toggle('done', session.isSignedIn);
    step1.classList.toggle('active', !session.isSignedIn);
    step2.classList.toggle('active', session.isSignedIn);
    step3.classList.toggle('active', session.isSignedIn);
    // A sign-in that ended by itself is renewed by the run.
    runBtn.disabled = !session.accessToken || running || busyElsewhere;
  }

  async function doSignIn() {
    if (running || busyElsewhere) return; // Another account halfway through would mix two people's classes.
    const cid = session.clientId || clientIdField.querySelector('input')?.value?.trim();
    if (!cid) {
      toast('Enter your Google OAuth Client ID first.', 'error');
      return;
    }
    session.clientId = cid;
    signInBtn.disabled = true;
    busyElsewhere = true;
    updateStepStates();
    mount(signInBtn, [icon('spinner', { size: 17, class: 'spin' }), 'Signing in…']);
    const { userId: person, driveId: drive } = session;
    try {
      await session.signIn();
      localStorage.setItem(CLIENT_ID_KEY, cid); // Only one that works is worth remembering.
      mount(signInBtn, [icon('check', { size: 17 }), 'Signed in']);
      signInBtn.classList.remove('primary');
      signInBtn.classList.add('success');
      mount(accountLine, session.account ? `Connected as ${session.account}` : 'Connected');
      // Nothing read for one account may end up in another's archive. The earlier
      // .zip was chosen by hand and is matched file by file, so it stays.
      if (!person || person !== session.userId) cache = { ...createCache(), known: cache.known };
      if (person ? person !== session.userId : !drive || drive !== session.driveId) picker.reset();
      busyElsewhere = false;
      if (session.missingScopes.length) {
        signInBtn.disabled = false;
        mount(signInBtn, [icon('google', { size: 17 }), 'Sign in again']);
        mount(accountLine, `${session.missingScopes.length} permissions were left unticked, so part of your classes cannot be read. Sign in again and tick every box.`);
      }
      updateStepStates();
      picker.setLoading(true);
      try {
        const courseList = await listCourses(session, config.courseStates);
        picker.setCourses(courseList);
      } catch (err) {
        const why = explain(err);
        picker.setProblem(`Your courses could not be read. ${why.reason}`);
        toast(`${why.reason} ${why.help}`, 'error', 9000);
      }
    } catch (err) {
      signInBtn.disabled = false;
      mount(signInBtn, [icon('google', { size: 17 }), 'Sign in with Google']);
      toast(err.message, 'error', 6000);
    } finally {
      busyElsewhere = false;
      updateStepStates();
    }
  }

  // Waits can last a minute; without a word the page would look stuck.
  let sayWait = null;
  session.onWait = (ms, limited) => {
    if (ms >= 4000) sayWait?.(`${limited ? 'Google asked us to slow down' : 'Google is not answering'}. Trying again in ${Math.round(ms / 1000)} seconds…`);
  };

  /** Google opens its window only after a click, so when the hour is up we ask for one and wait. */
  session.onNeedClick = (ask) => new Promise((resolve) => {
    const problem = el('div', { class: 'small' });
    const button = el('button', { class: 'btn primary', onClick: async () => {
      button.disabled = true;
      try {
        await ask();
        clickBox.style.display = 'none';
        resolve();
      } catch (err) {
        mount(problem, err.message);
      }
      button.disabled = false;
    } }, [icon('google', { size: 16 }), 'Continue']);
    mount(clickBox, el('div', { class: 'notice' }, [
      icon('info', { size: 18 }),
      el('div', {}, [
        el('strong', {}, 'Google’s one-hour sign-in ended. '), 'Nothing was lost. Press Continue and the archive goes on from here.',
        el('div', { style: { marginTop: '8px' } }, button), problem
      ])
    ]));
    clickBox.style.display = 'block';
    toast('Google needs you to sign in again. The archive is waiting.', 'default', 9000);
  });

  async function usePrevious(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || running || busyElsewhere) return;
    busyElsewhere = true;
    updateStepStates();
    mount(previousLine, [icon('spinner', { size: 14, class: 'spin' }), ' Checking the earlier archive…']);
    try {
      const { known } = await cacheFromArchive(await importFile(file));
      cache.known = known;
      mount(previousLine, `${known.size} files from “${file.name}” will be reused if they did not change.`);
    } catch (err) {
      offerPrevious(`That archive cannot be used: ${err.message} `);
    }
    busyElsewhere = false;
    updateStepStates();
  }

  function chosenCourses() {
    const ids = picker.getSelectedIds();
    if (ids.length) return ids;
    const typed = urlField.value.trim();
    if (!typed) return null;
    const fromUrl = decodeCourseId(parseClassroomUrl(typed));
    if (!fromUrl) throw new Error('That is not a Classroom course address. It should look like https://classroom.google.com/c/…');
    return [fromUrl];
  }

  async function doRun({ fresh = false } = {}) {
    if (running || busyElsewhere) return;
    let courseFilterIds;
    try {
      courseFilterIds = chosenCourses();
    } catch (err) {
      toast(err.message, 'error', 6000);
      return;
    }
    const person = session.userId || session.driveId || `unknown ${unknownRuns += 1}`;
    const choice = JSON.stringify([person, courseFilterIds, driveCheck.checked]);
    if ((fresh || choice !== lastChoice) && handlers.mayReplace?.() === false) return;
    lastChoice = choice;
    // Running a finished archive again reads the classes anew.
    if (fresh) cache = { ...createCache(), known: cache.known };
    finished = false;
    running = true;
    stopper = new AbortController();
    handlers.onBusy?.(true);
    runBtn.disabled = true;
    const signInWas = signInBtn.disabled;
    signInBtn.disabled = true;
    mount(runBtn, [icon('spinner', { size: 17, class: 'spin' }), 'Archiving…']);
    logEl.style.display = 'block';
    progressWrap.style.display = 'block';
    stopBtn.style.display = 'inline-flex';
    resultActions.style.display = 'none';
    clear(logEl);
    const bar = progressWrap.querySelector('.bar');

    const log = (msg, cls = '') => {
      logEl.appendChild(el('div', { class: cls, dir: 'auto' }, msg));
      logEl.scrollTop = logEl.scrollHeight;
    };
    sayWait = (message) => log(message);
    let counter = null; // One line that counts, instead of a line per file.

    try {
      const result = await scrapeClassroom({
        session,
        config,
        courseFilterIds,
        includeDrive: driveCheck.checked,
        cache,
        signal: stopper.signal,
        onProgress: (p) => {
          if (p.phase === 'warn') log(`⚠ ${p.message}`, 'l-warn');
          else if (p.phase === 'download') {
            if (!counter) logEl.appendChild(counter = el('div'));
            counter.textContent = p.message;
          } else log(p.message, p.phase === 'downloaded' || p.phase === 'crawled' ? 'l-ok' : '');
          if (p.total) bar.style.width = `${Math.round((p.current / p.total) * 100)}%`;
        }
      });
      bar.style.width = '100%';
      finished = true;
      handlers.onUnfinished?.(false);

      const archive = assembleArchive(result, {
        app: config.appName,
        appVersion: config.version,
        source: 'web-scrape',
        account: session.account
      });
      const fileMap = new Map();
      for (const [path, entry] of result.files) fileMap.set(path, entry.blob);
      const loaded = new LoadedArchive(archive, fileMap);
      loaded.fresh = true;
      handlers.onReady?.(loaded);

      const { in_archive: kept, files } = archive.report;
      log(`Done: ${kept.courses} courses, ${kept.items} items, ${kept.attachments} attachments, ${files} files.`, 'l-ok');
      mount(runBtn, [icon('refresh', { size: 17 }), 'Run again']);

      const { failed, partial } = summarize(archive.graph).totals;
      const gaps = failed + partial + archive.report.lists.filter((l) => l.state === 'failed' || l.state === 'partial').length;
      mount(resultActions, [
        renderReport(archive, { open: true }),
        el('div', { style: { display: 'flex', gap: '10px', flexWrap: 'wrap', marginTop: '12px' } }, [
          el('button', { class: 'btn primary', onClick: () => handlers.onComplete(loaded) }, [icon('eye', { size: 16 }), 'Open and save it']),
          gaps ? el('button', { class: 'btn', onClick: () => doRun() }, [
            icon('refresh', { size: 16 }), `Try the ${gaps} failed again`
          ]) : null
        ]),
        el('p', { class: 'small muted', style: { marginTop: '8px' } }, retryableCount(archive.graph, archive.report)
          ? 'Some of these can work on another try. What is already saved is not downloaded again.'
          : 'The archive is only in this tab until you save it with Export.')
      ]);
      resultActions.style.display = 'block';
      if (archive.report.complete) toast('Archive created. Everything Google returned is in it.', 'success');
      else toast('Archive created. See what could not be saved.', 'default', 6000);
    } catch (err) {
      const stopped = err.name === 'AbortError';
      log(stopped ? 'Stopped. What was read is kept; press Continue to go on.' : `✕ ${err.message}`, 'l-warn');
      mount(runBtn, [icon('refresh', { size: 17 }), stopped ? 'Continue' : 'Try again']);
      if (!stopped) toast(err.message, 'error', 6000);
      if (resultActions.childNodes.length) resultActions.style.display = 'block'; // The archive made before is still here.
      handlers.onUnfinished?.(cache.lists.size > 0);
    } finally {
      running = false;
      session.cancelRenewal?.();
      signInBtn.disabled = signInWas && session.isSignedIn;
      if (!session.isSignedIn) mount(signInBtn, [icon('google', { size: 17 }), 'Sign in again']);
      stopper = null;
      sayWait = null;
      stopBtn.style.display = 'none';
      clickBox.style.display = 'none';
      runBtn.disabled = false;
      handlers.onBusy?.(false);
    }
  }

  root.stop = () => stopper?.abort();
  return root;
}

/** Classroom addresses carry the course id in base64; Google's API wants the number. */
function decodeCourseId(id) {
  if (!id || /^\d+$/.test(id)) return id;
  try {
    const number = atob(id.replace(/-/g, '+').replace(/_/g, '/'));
    return /^\d+$/.test(number) ? number : id;
  } catch {
    return id;
  }
}

function clientIdInput(session) {
  const input = el('input', {
    type: 'text',
    placeholder: 'xxxxxxxx.apps.googleusercontent.com',
    value: session.clientId || '',
    onInput: () => { session.clientId = input.value.trim(); }
  });
  return el('div', { class: 'field' }, [
    el('label', {}, 'Google OAuth Client ID'),
    input,
    el('div', { class: 'small muted', style: { marginTop: '6px' } }, [
      'One-time setup — see the ',
      el('a', { href: 'https://github.com/grloper/classroom-archiver/blob/main/docs/web-app-guide.md', target: '_blank', rel: 'noopener' }, 'setup guide'),
      '. The Client ID is safe to paste; it is not a secret.'
    ])
  ]);
}

function setupNotice() {
  return el('div', { class: 'notice info', style: { marginBottom: '20px' } }, [
    icon('info', { size: 18 }),
    el('div', {}, [
      'This app isn’t pre-configured with a Google Client ID. Create one for free (2 minutes) using the ',
      el('a', { href: 'https://github.com/grloper/classroom-archiver/blob/main/docs/web-app-guide.md', target: '_blank', rel: 'noopener' }, 'web app guide'),
      ', then paste it below. Or use the demo / open an existing archive with no setup at all.'
    ])
  ]);
}

function step(num, title, desc, children) {
  return el('div', { class: 'step' }, [
    el('div', { class: 'step-num' }, String(num)),
    el('div', { class: 'step-content' }, [
      el('h3', {}, title),
      el('p', {}, desc),
      ...children
    ])
  ]);
}
