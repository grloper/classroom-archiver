import { el, clear, icon } from '../util/dom.js';
import { safeUrl, linkHost } from '../util/links.js';
import { safeFilename, shownName } from '../util/paths.js';
import { fileKind, providerLabel, bytesToSize } from '../util/format.js';
import { triggerDownload } from '../archive/exporter.js';
import { openLayer } from './back.js';

/**
 * Open an attachment. Downloaded files (present in the loaded archive) preview
 * inline; reference-only attachments (links/youtube/forms, or files not in this
 * archive) open their source URL in a new tab.
 */
export function openAttachment(loaded, att) {
  const kind = fileKind(att.mime_type, att.filename);
  const url = att.local_path ? loaded.resolve(att.local_path, viewType(kind, att)) : null;

  // No local file: fall back to the source link.
  if (!url) {
    const link = safeUrl(att.source_url) || safeUrl(att.download_url);
    if (link && att.status !== 'failed' && !att.local_path) {
      window.open(link, '_blank', 'noopener,noreferrer');
    } else if (att.local_path || att.reason) {
      openModal(att, el('div', { class: 'preview-fallback' }, [
        icon('info', { size: 32 }),
        el('p', {}, att.local_path ? 'This file is missing from the archive that you opened.' : att.reason),
        att.help && !att.local_path ? el('p', { class: 'small' }, att.help) : null
      ]));
    } else {
      openModal(att, el('div', { class: 'preview-fallback' }, [
        icon('info', { size: 32 }),
        el('p', {}, 'This attachment has no downloaded file or link to preview.')
      ]));
    }
    return;
  }

  let body;
  if (kind === 'image') {
    body = el('img', { alt: shownName(att.filename) });
    // A drawing can hold scripts. Inside a data: address it can never act as part of this site.
    if (isSvg(att)) loaded.fileBlob(att.local_path).text().then((svg) => { body.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.toWellFormed?.() ?? svg)}`; });
    else body.src = url;
  } else if (kind === 'video') {
    body = el('video', { src: url, controls: true });
  } else if (kind === 'audio') {
    body = el('audio', { src: url, controls: true, style: { width: '90%' } });
  } else if (kind === 'pdf' || kind === 'text') {
    body = el('iframe', { src: url, title: shownName(att.filename) });
  } else {
    const blob = loaded.fileBlob(att.local_path);
    body = el('div', { class: 'preview-fallback' }, [
      icon('file', { size: 36 }),
      el('h3', { style: { margin: '10px 0 4px' } }, shownName(att.filename)),
      el('p', { class: 'muted' }, `${providerLabel(att.provider)} · ${bytesToSize(att.bytes || (blob && blob.size))}`),
      el('button', {
        class: 'btn primary', style: { marginTop: '12px' },
        onClick: () => blob && triggerDownload(blob, saveName(att))
      }, [icon('download', { size: 16 }), 'Download file'])
    ]);
  }
  openModal(att, body, loaded, kind === 'pdf' ? url : null);
}

/**
 * The type we let the browser show a file as. An attachment must never run as a
 * web page inside this app, so web pages open as plain text, and a type that
 * is not on the list is only bytes. Browsers still recognize pictures and
 * sound by themselves; without any type they would also recognize a web page.
 */
function viewType(kind, att) {
  if (kind === 'pdf') return 'application/pdf';
  if (kind === 'text') return 'text/plain;charset=utf-8';
  if (kind === 'video' || kind === 'audio') return SOUND_TYPES[(att.filename || '').split('.').pop().toLowerCase()] || (kind === 'video' ? 'video/mp4' : 'audio/mpeg');
  return /^(image\/(png|jpe?g|gif|webp|bmp|avif|hei[cf]|x-icon))$/i.test(att.mime_type || '') ? att.mime_type : kind === 'image' ? 'image/png' : 'application/octet-stream';
}

const SOUND_TYPES = {
  webm: 'video/webm', ogv: 'video/ogg', mov: 'video/quicktime', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac'
};

const isSvg = (att) => /svg/i.test(att.mime_type || '') || /\.svg$/i.test(att.filename || '');

const saveName = (att) => safeFilename(att.filename.replace(/^\[My Submission\]\s*/, ''));

/** `page` is the address of a PDF: phones show one page of it or none inside another page, and all of it in a tab. */
function openModal(att, body, loaded, page) {
  const overlay = el('div', { class: 'modal-overlay' });
  const close = openLayer(() => {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
  });
  function onKey(e) {
    if (e.key === 'Escape') close();
  }
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });
  document.addEventListener('keydown', onKey);

  const actions = [];
  if (page) {
    actions.push(el('a', { class: 'btn sm phone-only', href: page, target: '_blank', rel: 'noopener' }, [icon('eye', { size: 15 }), 'Open']));
  }
  const blob = loaded && att.local_path ? loaded.fileBlob(att.local_path) : null;
  if (blob) {
    actions.push(el('button', {
      class: 'btn sm', onClick: () => triggerDownload(blob, saveName(att))
    }, [icon('download', { size: 15 }), 'Download']));
    // Other copies of the same document, such as the editable Word file.
    for (const copy of (att.downloaded_files || []).slice(1)) {
      const other = copy.label !== 'shortcut' && loaded.fileBlob(copy.local_path);
      if (other) {
        actions.push(el('button', { class: 'btn sm', onClick: () => triggerDownload(other, safeFilename(copy.filename)) },
          [icon('download', { size: 15 }), String(copy.label).toUpperCase()]));
      }
    }
  }
  if (safeUrl(att.source_url)) {
    actions.push(el('a', {
      class: 'btn sm', href: safeUrl(att.source_url), target: '_blank', rel: 'noopener noreferrer', title: linkHost(att.source_url)
    }, [icon('external', { size: 15 }), 'Source']));
  }
  actions.push(el('button', { class: 'icon-btn modal-close', onClick: close, title: 'Close', 'aria-label': 'Close' }, icon('x', { size: 18 })));

  const modal = el('div', { class: 'modal' }, [
    el('div', { class: 'modal-head' }, [
      icon(fileKind(att.mime_type, att.filename) === 'image' ? 'image' : 'file', { size: 18 }),
      el('div', { class: 'm-title', dir: 'auto' }, shownName(att.filename)),
      ...actions
    ]),
    el('div', { class: 'modal-body' }, body)
  ]);
  clear(overlay).appendChild(modal);
  document.body.appendChild(overlay);
}
