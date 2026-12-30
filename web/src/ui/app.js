import { el, clear, mount, icon } from '../util/dom.js';
import { config } from '../../config.js';
import { initTheme, toggleTheme, currentTheme } from './theme.js';
import { toast } from './toast.js';
import { renderLanding } from './landing.js';
import { renderScraper } from './scraperView.js';
import { renderViewer } from './viewer.js';
import { listenForBack, openLayer, dropLayers } from './back.js';
import { hasUnmarkedWork, hasUnknownAudience } from '../archive/format.js';
import { importFile, importFromUrl, importFromShareData, checkAddress } from '../archive/importer.js';
import { exportZip, exportShareZip, exportJson, triggerDownload, suggestFilename, buildInlineShareLink, buildSrcShareLink } from '../archive/exporter.js';

/** `fresh` is an archive that was just made and exists only in this tab until it is saved. */
const state = { loaded: null, busy: false, fresh: null, unfinished: false, hash: null, wizard: null };
let appRoot;
let contentRoot;
let loading = null; // Stops the reading of an archive that nobody waits for any more.
let shown = 0; // Counts pages, so that something slow can tell whether its page is still the one on screen.

export function startApp(rootEl) {
  appRoot = rootEl;
  if (isFramed()) return mount(appRoot, framedNotice());
  initTheme();
  mount(appRoot, [renderTopbar(), (contentRoot = el('div', { class: 'content' }))]);
  listenForBack();
  window.addEventListener('hashchange', route);
  // A fresh archive lives only in this tab until it is saved.
  window.addEventListener('beforeunload', (e) => {
    if (wouldLose()) e.preventDefault();
  });
  return route();
}

/** Inside a frame of another site, that site could lay something over our buttons and have people press them unknowingly. */
function isFramed() {
  if (!window.top || window.top === window.self) return false;
  try {
    return !window.top.location.origin; // Readable only for a page of this same site.
  } catch {
    return true;
  }
}

function framedNotice() {
  return el('div', { class: 'empty' }, [
    el('h3', {}, 'Open this in a tab of its own'),
    el('p', { class: 'muted' }, 'For your safety, Classroom Archiver does not run inside another website.'),
    el('a', { class: 'btn primary', href: location.href, target: '_blank', rel: 'noopener' }, 'Open Classroom Archiver')
  ]);
}

// ---------- Top bar ----------
function renderTopbar() {
  const actions = el('div', { class: 'topbar-actions' });
  const bar = el('header', { class: 'topbar' }, [
    // Asked before the address changes, so that a Cancel leaves everything where it is.
    el('div', { class: 'brand', onClick: () => { if (mayLeave()) navigate('#/'); } }, [
      el('div', { class: 'brand-mark' }, icon('archive', { size: 20 })),
      el('div', { class: 'brand-name' }, config.appName),
      el('span', { class: 'brand-badge' }, `v${config.version}`)
    ]),
    el('div', { class: 'topbar-spacer' }),
    actions
  ]);
  bar._actions = actions;
  refreshTopbarActions(bar);
  appRoot._topbar = bar;
  return bar;
}

function refreshTopbarActions(bar = appRoot?._topbar) {
  if (!bar) return;
  const actions = bar._actions;
  const children = [];
  bar.classList.toggle('has-archive', Boolean(state.loaded));
  if (state.loaded) {
    children.push(el('button', { class: 'btn subtle sm', onClick: openExportMenu }, [icon('download', { size: 16 }), el('span', { class: 'btn-label' }, 'Export')]));
    children.push(el('button', { class: 'btn subtle sm', onClick: openShare }, [icon('share', { size: 16 }), el('span', { class: 'btn-label' }, 'Share')]));
    children.push(el('button', { class: 'btn ghost sm', onClick: closeArchive, title: 'Close archive', 'aria-label': 'Close archive' }, [icon('x', { size: 16 })]));
  }
  children.push(themeButton());
  mount(actions, children);
}

function themeButton() {
  const btn = el('button', { class: 'icon-btn', title: 'Toggle theme', 'aria-label': 'Toggle theme' }, icon(currentTheme() === 'dark' ? 'sun' : 'moon', { size: 18 }));
  btn.addEventListener('click', () => { toggleTheme(); mount(btn, icon(currentTheme() === 'dark' ? 'sun' : 'moon', { size: 18 })); });
  return btn;
}

// ---------- Routing ----------
function navigate(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}

function parseHash() {
  let raw = location.hash.replace(/^#/, '') || '/';
  // Some chats and mail programs write a link their own way: #%2Fview%3Fdata%3D…
  if (/^%2f/i.test(raw) || /^[^?]*%3f/i.test(raw) || /^[^?]*\?(data|src)%3d/i.test(raw)) {
    try {
      raw = decodeURIComponent(raw);
    } catch {
      // Not written like that after all.
    }
  }
  const cut = raw.indexOf('?');
  const [path, query] = cut < 0 ? [raw, ''] : [raw.slice(0, cut), raw.slice(cut + 1)];
  const params = new URLSearchParams(query);
  // An address that was put in by hand, with its own ? and & in it.
  const byHand = /^src=(https?:\/\/.*)$/is.exec(query);
  if (byHand) params.set('src', byHand[1]);
  return { path: path || '/', params };
}

const isUnsaved = () => Boolean(state.fresh && !state.fresh.exported);
const wouldLose = () => state.busy || state.unfinished || isUnsaved();

/** Leaving the page that holds an unsaved archive throws it away, so it takes a yes. */
function mayLeave() {
  if (!wouldLose()) return true;
  const question = state.busy || (state.unfinished && !isUnsaved())
    ? 'The archive is not finished. Leave this page and lose what was read so far?'
    : `This archive was not saved yet. Leave and lose it? To keep it, press Cancel${state.wizard ? ', then Open and save it,' : ''} and use Export → Download .zip.`;
  if (!window.confirm(question)) return false;
  state.wizard?.stop();
  state.busy = false;
  state.unfinished = false;
  state.fresh = null;
  return true;
}

async function route() {
  const { path, params } = parseHash();
  const opensFresh = path === '/view' && ![...params].length && state.loaded && state.loaded === state.fresh;
  if (state.hash !== null && wouldLose() && !opensFresh) {
    if (location.hash === state.hash) return undefined; // Back from a Cancel: the page is still there.
    if (!mayLeave()) {
      location.hash = state.hash;
      return undefined;
    }
  }
  dropLayers();
  shown += 1;
  loading?.abort();
  state.hash = location.hash;
  state.wizard = null;
  state.unfinished = false;

  if (path === '/scrape') {
    setLoaded(null);
    // A run that was left behind still ends a moment later; it has no say any more.
    const current = (act) => (value) => { if (state.wizard === wizard) act(value); };
    const wizard = renderScraper({
      onReady: current((loaded) => { state.fresh = loaded; }),
      onComplete: current((loaded) => { setLoaded(loaded); navigate('#/view'); }),
      onBusy: current((busy) => { state.busy = busy; }),
      onUnfinished: current((unfinished) => { state.unfinished = unfinished; }),
      mayReplace: () => !isUnsaved() || window.confirm('The archive you just made was not saved. Make a new one in its place? To keep it, press Cancel, then Open and save it.')
    });
    state.wizard = wizard;
    return show(wizard);
  }

  if (path === '/demo') {
    return loadInto(() => importFromUrl(new URL('sample/demo-archive.json', document.baseURI).toString()), 'Loading demo…');
  }

  if (path === '/view') {
    if (params.get('data')) {
      return loadInto(() => importFromShareData(params.get('data')), 'Opening shared archive…', { link: true });
    }
    if (params.get('src')) {
      return loadInto((options) => importFromUrl(params.get('src'), options), 'Loading archive…', { link: true });
    }
    if (state.loaded && showViewer()) return undefined;
  }

  showLanding();
}

function showViewer() {
  try {
    show(renderViewer(state.loaded));
    return true;
  } catch (err) {
    console.error(err);
    toast('This archive cannot be shown. Its index does not look like one of ours.', 'error', 6000);
    return false;
  }
}

/** Landing / import page, when there is no archive to show. */
function showLanding() {
  setLoaded(null);
  show(renderLanding({
    onFile: (file) => loadInto((options) => importFile(file, options), 'Opening archive…'),
    onUrl: (url) => navigate(`#/view?src=${encodeURIComponent(url)}`),
    onDemo: () => navigate('#/demo'),
    onScrape: () => navigate('#/scrape')
  }));
}

/** `link`: the address itself names the archive. It stays, so a reload opens it again and Back leaves it. */
async function loadInto(loader, message, { link = false } = {}) {
  if (!mayLeave()) return;
  const mine = (shown += 1);
  loading?.abort();
  const { signal } = (loading = new AbortController());
  const screen = loadingScreen(message);
  show(screen);
  try {
    const loaded = await loader({ signal, onProgress: (p) => { screen.querySelector('h3').textContent = p.message; } });
    if (mine !== shown) { // The person went on to another page meanwhile.
      loaded.dispose();
      return;
    }
    setLoaded(loaded);
    if (link) {
      if (!showViewer()) showLanding();
    } else if (location.hash === '#/demo' && location.replace) {
      location.replace('#/view'); // Back must not land on the demo again, which would only reopen it.
    } else if (location.hash !== '#/view') {
      location.hash = '#/view';
    } else {
      await route();
    }
  } catch (err) {
    if (mine !== shown) return;
    console.error(err);
    toast(err.message || 'Could not open that archive.', 'error', 6000);
    showLanding();
  }
}

function setLoaded(loaded) {
  if (state.loaded && state.loaded !== loaded) state.loaded.dispose?.();
  state.loaded = loaded;
  refreshTopbarActions();
}

function closeArchive() {
  if (!mayLeave()) return;
  setLoaded(null);
  navigate('#/');
}

function show(node) {
  mount(contentRoot, node);
  window.scrollTo?.(0, 0); // On a phone the page itself scrolls, and the last page may have been long.
}

function loadingScreen(message) {
  return el('div', { class: 'empty', style: { paddingTop: '120px' } }, [
    el('div', { class: 'empty-ic' }, icon('spinner', { size: 40, class: 'spin' })),
    el('h3', {}, message || 'Loading…')
  ]);
}

// ---------- Export & Share ----------
function loadedFilesForExport(loaded) {
  // Convert LoadedArchive.files (Map path→Blob) into the exporter's shape.
  const files = new Map();
  for (const [path, blob] of loaded.files.entries()) files.set(path, { blob });
  return files;
}

/** Older archives do not mark whose file is whose, so those files stay out of anything shared. */
const unsureNote = (loaded) => (hasUnmarkedWork(loaded.graph)
  ? ' This archive was made by an older version that did not mark which files are yours, so all Drive files of assignments are left out.' : '')
  + (hasUnknownAudience(loaded.archive) ? ' This archive does not say which items were only for some students, so look it over before you share it.' : '');

function openExportMenu() {
  const { loaded } = state; // Packing takes a while, and another archive may be opened meanwhile.
  const overlay = modalShell('Export archive');
  const body = overlay._body;
  const hasFiles = loaded.hasFiles;
  mount(body, [
    exportOption('download', 'Download .zip', hasFiles
      ? 'Everything: all files, your own work and grades. This is your backup; keep it to yourself.'
      : 'Archive structure and metadata (this archive has no bundled files).', async (btn) => {
      btn.disabled = true;
      mount(btn, [icon('spinner', { size: 16, class: 'spin' }), 'Packaging…']);
      try {
        let problems = null;
        const blob = await exportZip(loaded.archive, loadedFilesForExport(loaded), {
          integrity: loaded.integrity,
          onProblems: (p) => { problems = p; },
          onProgress: (p) => { if (p.message) mount(btn, [icon('spinner', { size: 16, class: 'spin' }), p.message]); }
        });
        triggerDownload(blob, suggestFilename(loaded.archive, 'zip'));
        overlay._close();
        loaded.exported = true;
        const lost = problems ? problems.missing.length + problems.damaged.length : 0;
        if (lost) toast(`Saved, but ${lost} files were already missing or damaged in the archive you opened. The report lists them.`, 'error', 9000);
        else toast('Archive downloaded. Every file in it was checked.', 'success');
      } catch (err) {
        toast(err.message, 'error', 6000);
        btn.disabled = false;
        mount(btn, 'Download .zip');
      }
    }),
    exportOption('share', 'Download a copy for sharing', `A .zip with the class material${hasFiles ? ' and its files' : ''}, without your grades, your own work, your drafts, anything given only to some students, and your account.${unsureNote(loaded)}`, async (btn) => {
      btn.disabled = true;
      try {
        let lost = 0;
        const blob = await exportShareZip(loaded.archive, loadedFilesForExport(loaded), {
          integrity: loaded.integrity,
          onProblems: (p) => { lost = p.missing.length + p.damaged.length; },
          onProgress: (p) => { if (p.message) mount(btn, [icon('spinner', { size: 16, class: 'spin' }), p.message]); }
        });
        triggerDownload(blob, suggestFilename(loaded.archive, 'zip').replace(/\.zip$/, '-to-share.zip'));
        overlay._close();
        if (lost) toast(`Copy for sharing downloaded, but ${lost} files are missing or damaged in the archive you opened. The report inside lists them.`, 'error', 9000);
        else toast('Copy for sharing downloaded.', 'success');
      } catch (err) {
        toast(err.message, 'error', 6000);
        overlay._close();
      }
    }),
    exportOption('file', 'Download .json', 'The text and links only, no files. It also holds your grades, your own work and your account, so keep it to yourself.', (btn) => {
      triggerDownload(exportJson(loaded.archive), suggestFilename(loaded.archive, 'json'));
      overlay._close();
      toast('JSON downloaded.', 'success');
    })
  ]);
}

async function openShare() {
  const overlay = modalShell('Share archive');
  const body = overlay._body;
  mount(body, [
    el('div', { class: 'empty', style: { padding: '20px 0' } }, [
      icon('spinner', { size: 30, class: 'spin' }),
      el('div', { style: { marginTop: '10px' } }, 'Generating link…')
    ])
  ]);
  const { loaded } = state;
  const inline = await buildInlineShareLink(loaded.archive).catch((err) => {
    console.error(err);
    return { ok: false, reason: 'The link could not be made here. Use Export → Download a copy for sharing.' };
  });
  const children = [];

  if (inline.ok) {
    children.push(el('p', { class: 'small muted' }, 'Anyone with this link can view the courses, assignments and structure — no login or install. Your grades, your own work and anything the teacher gave only to some students are left out. Files are not included in a link.' + unsureNote(loaded)));
    children.push(linkRow(inline.url));
    if (inline.url.length > LONG_LINK) {
      children.push(el('p', { class: 'small muted', style: { marginTop: '8px' } }, `This link is long (${inline.url.length.toLocaleString('en')} characters), and some chats cut long links. If it does not open for the other person, send it by email or send the copy for sharing.`));
    }
  } else {
    children.push(el('div', { class: 'notice' }, [icon('info', { size: 18 }), inline.reason]));
  }
  children.push(el('div', { class: 'divider-or', style: { margin: '18px 0' } }, 'to share files too'));
  children.push(el('p', { class: 'small muted' }, [
    'Use ', el('strong', {}, 'Export → Download a copy for sharing'), ' and send that .zip as it is: whoever gets it opens it here. Do not send the full .zip: it also holds your grades, your own work and your account.'
  ]));
  children.push(el('p', { class: 'small muted', style: { marginTop: '10px' } },
    'For a link that opens the files too, put that copy in a public GitHub repository or in Dropbox, and paste its address here. Google Drive and OneDrive do not let other pages read files, so their links do not work.'));
  children.push(hostedLink());
  mount(body, children);
}

/** Discord cuts at 2,000 characters and Telegram at 4,096. */
const LONG_LINK = 2000;

/** Turns the address of an uploaded copy into a link, after trying that it opens. */
function hostedLink() {
  const result = el('div');
  const input = el('input', {
    type: 'url', class: 'link-field', placeholder: 'https://github.com/…/my-class-to-share.zip', 'aria-label': 'Address of the uploaded copy',
    onKeydown: (e) => { if (e.key === 'Enter') make(); }
  });
  const button = el('button', { class: 'btn', onClick: () => make() }, 'Make link');
  async function make() {
    if (!input.value.trim() || button.disabled) return;
    button.disabled = true;
    mount(result, el('p', { class: 'small muted' }, 'Trying that address…'));
    try {
      mount(result, linkRow(buildSrcShareLink(await checkAddress(input.value))));
    } catch (err) {
      mount(result, el('div', { class: 'notice', style: { marginTop: '10px' } }, [icon('info', { size: 18 }), err.message]));
    }
    button.disabled = false;
  }
  return el('div', {}, [el('div', { style: { display: 'flex', gap: '8px', marginTop: '10px' } }, [input, button]), result]);
}

function linkRow(url) {
  const input = el('input', {
    type: 'text', class: 'link-field', value: url, readonly: true, 'aria-label': 'Share link',
    onClick: (e) => e.target.select()
  });
  const copyBtn = el('button', { class: 'btn primary', onClick: async () => {
    try { await navigator.clipboard.writeText(url); toast('Link copied!', 'success'); }
    catch { input.select(); toast('Press Ctrl/Cmd+C to copy.', 'default'); }
  } }, [icon('share', { size: 16 }), 'Copy']);
  return el('div', { style: { display: 'flex', gap: '8px', marginTop: '10px' } }, [input, copyBtn]);
}

function exportOption(iconName, title, desc, onClick) {
  const btn = el('button', {
    class: 'panel', style: {
      display: 'flex', alignItems: 'center', gap: '14px', textAlign: 'left', width: '100%',
      padding: '14px 16px', marginBottom: '10px', cursor: 'pointer', color: 'var(--text)', font: 'inherit'
    }
  }, [
    el('div', { style: { display: 'grid', placeItems: 'center', width: '40px', height: '40px', borderRadius: '10px', background: 'var(--primary-soft)', color: 'var(--primary-strong)', flexShrink: '0' } }, icon(iconName, { size: 20 })),
    el('div', {}, [el('div', { style: { fontWeight: '650' } }, title), el('div', { class: 'small muted' }, desc)])
  ]);
  btn.addEventListener('click', () => onClick(btn));
  return btn;
}

function modalShell(title) {
  const overlay = el('div', { class: 'modal-overlay' });
  const close = openLayer(() => overlay.remove());
  overlay._close = close;
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  const body = el('div', { class: 'modal-text', style: { padding: '18px' } });
  const modal = el('div', { class: 'modal small-modal', style: { width: 'min(560px, 100%)' } }, [
    el('div', { class: 'modal-head' }, [
      el('div', { class: 'm-title' }, title),
      el('button', { class: 'icon-btn', onClick: close, title: 'Close', 'aria-label': 'Close' }, icon('x', { size: 18 }))
    ]),
    body
  ]);
  clear(overlay).appendChild(modal);
  document.body.appendChild(overlay);
  overlay._body = body;
  return overlay;
}
