import { el, icon } from '../util/dom.js';
import { safeUrl, openLabel } from '../util/links.js';
import { summarize } from '../archive/report.js';

const GROUPS = [
  ['failed', 'Not saved', 'danger'],
  ['partial', 'Partly saved', 'warning'],
  ['not_asked', 'Not downloaded', 'warning'],
  ['pending', 'Not downloaded', 'warning'],
  ['link_only', 'Saved as a link', 'muted']
];

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The honest summary shown when an archive is made and whenever one is opened:
 * what Google returned, what is here, and every item that is not, with why and
 * what to do.
 */
export function renderReport(archive, { integrity = null, open = false } = {}) {
  const { report, graph } = archive;
  const { totals, problems, fromFolders, fromText } = summarize(graph);
  const orphans = (graph.courses || []).flatMap((c) => c.topics || []).flatMap((t) => t.materials || []).filter((m) => m.synthetic).length;
  const badLists = (report?.lists || []).filter((l) => l.state === 'failed' || l.state === 'partial');
  const broken = integrity ? integrity.missing.length + integrity.damaged.length : 0;
  const spoiled = integrity?.truncated || integrity?.textOnly || integrity?.index.length;
  if (!report && !broken && !spoiled) return null; // Older archives carry no report.

  const lost = totals.failed + totals.partial + badLists.length + broken;
  const empty = report?.in_archive.courses === 0;
  const good = !lost && !spoiled && !empty && report?.counts_match !== false && !totals.not_asked && !totals.pending;
  const headline = good
    ? archive.meta?.shared ? 'A copy for sharing, without grades and personal work' : 'Everything Google returned is in this archive'
    : integrity?.textOnly
      ? 'This copy holds the text and links, not the files'
    : lost
      ? `${plural(lost, 'thing needs', 'things need')} your attention`
      : empty ? 'Google returned no classes for this account' : 'This archive is not complete';

  const numbers = report?.from_google
    ? `${plural(report.in_archive.items, 'item')} and ${plural(report.in_archive.attachments, 'attachment')}` +
      (report.counts_match ? ', the same numbers Google returned.' : `. Google returned ${report.from_google.items} and ${report.from_google.attachments}: please run the archive again.`)
    : '';
  const extra = [
    fromFolders ? plural(fromFolders, 'file') + ' found inside Drive folders' : '',
    fromText ? plural(fromText, 'Drive file') + ' linked in the text' : '',
    orphans ? 'your work on ' + plural(orphans, 'assignment that is gone', 'assignments that are gone') : ''
  ].filter(Boolean).join(' and ');
  const states = [
    [totals.complete + totals.folder, 'saved'], [totals.partial, 'partly saved'], [totals.link_only, 'kept as links'],
    [totals.failed, 'not saved'], [totals.not_asked + totals.pending, 'not downloaded']
  ].filter(([n]) => n).map(([n, label]) => `${n} ${label}`).join(' · ');

  const sections = [];
  if (integrity?.textOnly) sections.push(note(`${plural(integrity.expected, 'file')} belong to this archive and are not in a .json. Open the .zip of the same archive to see them.`));
  if (integrity?.index.length) {
    sections.push(group('The index of this .zip', 'danger', integrity.index.map((d) => ({
      name: d.path, reason: `${d.reason[0].toUpperCase()}${d.reason.slice(1)}.`,
      help: report ? 'The text shown here may differ from what was saved. Use another copy of the .zip if you have one.' : 'The spare index was used, so the original report and Google’s own answers are not in this copy. Use another copy of the .zip if you have one.'
    })), true));
  }
  if (integrity?.truncated) sections.push(note('This .zip was cut short, probably by an interrupted download or copy. Everything before the cut is here.'));
  if (integrity?.damaged.length) sections.push(group(`Damaged in this .zip (${integrity.damaged.length})`, 'danger', integrity.damaged.map((d) => ({ name: d.path, reason: d.reason, help: 'Use another copy of the .zip.' })), true));
  if (integrity?.missing.length) sections.push(group(`Missing from this .zip (${integrity.missing.length})`, 'danger', integrity.missing.map((d) => ({ name: d.path, reason: d.reason, help: 'Use another copy of the .zip.' })), true));
  if (badLists.length) {
    sections.push(group(`Lists Google did not return in full (${badLists.length})`, 'danger', badLists.map((l) => ({
      name: `${l.list} in “${l.course}”`,
      reason: `${l.state === 'failed' ? 'Nothing was read.' : `Only ${l.count} were read.`} ${l.reason}`,
      help: l.help
    })), true));
  }
  for (const [state, label, tone] of GROUPS) {
    const list = problems.filter((p) => p.state === state);
    if (list.length) {
      sections.push(group(`${label} (${list.length})`, tone, list.map((p) => ({ ...p, where: [p.course, p.topic, p.item].join(' › ') })), state === 'failed'));
    }
  }
  const left = (report?.lists || []).filter((l) => l.state === 'not_asked');
  if (left.length) sections.push(group(`Not part of this archive (${left.length})`, 'muted', left.map((l) => ({ name: `${l.list} in “${l.course}”`, reason: l.reason, help: l.help }))));
  if (integrity?.extra.length) sections.push(group(`Files the index does not mention (${integrity.extra.length})`, 'muted', integrity.extra.map((d) => ({ name: d.path, reason: 'It is in the .zip and is kept when you export again.' }))));
  if (report?.google_limits?.length) {
    sections.push(el('details', { class: 'report-group' }, [
      el('summary', {}, 'What Google gives to no app'),
      el('ul', { class: 'report-list' }, report.google_limits.map((l) => el('li', {}, l)))
    ]));
  }

  return el('details', { class: `report ${good ? 'good' : 'warn'}`, open: open || (!good && Boolean(lost || spoiled || empty)) }, [
    el('summary', { class: 'report-head' }, [
      icon(good ? 'check' : 'info', { size: 20 }),
      el('div', {}, [
        el('div', { class: 'report-title' }, headline),
        el('div', { class: 'small' }, [numbers, extra && `Also here: ${extra}.`, states].filter(Boolean).join(' ')),
        integrity?.ok && !broken ? el('div', { class: 'small' }, `${plural(integrity.ok, 'file')} checked in this .zip${integrity.unchecked ? '' : ', all identical to what was downloaded'}.`) : null
      ])
    ]),
    el('div', { class: 'report-body' }, sections)
  ]);
}

const note = (text) => el('p', { class: 'report-note' }, text);

function group(title, tone, rows, open = false) {
  return el('details', { class: `report-group ${tone}`, open }, [
    el('summary', {}, title),
    el('ul', { class: 'report-list' }, rows.map((row) => el('li', {}, [
      el('div', { class: 'report-name', dir: 'auto' }, row.name),
      row.where ? el('div', { class: 'small muted', dir: 'auto' }, row.where) : null,
      row.reason ? el('div', { class: 'small' }, row.reason) : null,
      row.help ? el('div', { class: 'small muted' }, row.help) : null,
      safeUrl(row.url) ? el('a', { class: 'small', href: safeUrl(row.url), target: '_blank', rel: 'noopener noreferrer' }, openLabel(row.url, 'google.com', 'Open it at Google')) : null
    ])))
  ]);
}
