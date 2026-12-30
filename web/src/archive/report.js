/**
 * The archive's own account of itself: how much Google returned, how much of
 * it is here, and every single thing that is not, with the reason. Pure, so
 * the same code reports after an archive is made and after one is opened.
 */

export const STATES = ['complete', 'folder', 'partial', 'link_only', 'failed', 'not_asked', 'pending'];

/** Things Google's Classroom API has no way to return, so no app can save them. */
export const GOOGLE_LIMITS = [
  'Class comments and private comments. Google’s interface for apps does not include them.',
  'The order a teacher gave items by dragging them. Google does not share it, so items are sorted from newest to oldest.',
  'Answers given inside Google Forms.',
  'Items the teacher deleted.'
];

export function eachAttachment(graph, visit) {
  for (const course of graph?.courses || []) {
    for (const topic of course.topics || []) {
      for (const item of topic.materials || []) {
        for (const attachment of item.attachments || []) visit(attachment, { course, topic, item });
      }
    }
  }
}

/** Per-state totals and the list of attachments that are not fully saved. */
export function summarize(graph) {
  const totals = Object.fromEntries(STATES.map((s) => [s, 0]));
  const problems = [];
  let fromFolders = 0;
  let fromText = 0;
  let files = 0;
  eachAttachment(graph, (a, where) => {
    if (a.parent_id) fromFolders += 1;
    else if (a.from_text) fromText += 1;
    files += (a.downloaded_files || []).filter((f) => f.label !== 'shortcut').length;
    const state = STATES.includes(a.status) ? a.status : 'pending';
    totals[state] += 1;
    if (state === 'complete' || state === 'folder') return;
    problems.push({
      id: a.id, state, name: a.filename, course: where.course.name, topic: where.topic.title, item: where.item.title,
      reason: a.reason || a.skipped_reason || '', help: a.help || '', retryable: Boolean(a.retryable), url: a.source_url || null
    });
  });
  return { totals, problems, files, fromFolders, fromText };
}

/**
 * `google` holds the counts taken from Google's raw answers, before any of our
 * own processing. They must match what ended up in the graph.
 */
export function buildReport(graph, { lists = [], google = null } = {}) {
  const inArchive = { courses: 0, topics: 0, items: 0, attachments: 0 };
  for (const course of graph.courses || []) {
    inArchive.courses += 1;
    for (const topic of course.topics || []) {
      if (!topic.synthetic) inArchive.topics += 1;
      inArchive.items += topic.materials.filter((m) => !m.synthetic).length;
      for (const item of topic.materials) inArchive.attachments += item.attachments.filter((a) => !a.parent_id && !a.from_text).length;
    }
  }
  const { totals, files, fromFolders, fromText } = summarize(graph);
  const badLists = lists.filter((l) => l.state === 'failed' || l.state === 'partial');
  const countsMatch = !google || Object.keys(inArchive).every((k) => google[k] === inArchive[k]);
  return {
    // Links and videos can only ever be links, so they do not make an archive incomplete.
    complete: countsMatch && !badLists.length && !totals.failed && !totals.partial && !totals.not_asked && !totals.pending,
    counts_match: countsMatch,
    from_google: google,
    in_archive: inArchive,
    attachments: totals,
    files,
    files_from_folders: fromFolders,
    files_from_text: fromText,
    lists,
    google_limits: GOOGLE_LIMITS
  };
}

/** How many failures another try could fix. */
export function retryableCount(graph, report) {
  const lists = (report?.lists || []).filter((l) => l.retryable && l.state !== 'complete').length;
  return lists + summarize(graph).problems.filter((p) => p.retryable).length;
}

const WORDS = { partial: 'PARTLY SAVED', failed: 'NOT SAVED', link_only: 'LINK ONLY', not_asked: 'NOT DOWNLOADED', pending: 'NOT DOWNLOADED' };

/**
 * REPORT.txt inside the .zip, readable without the app. `lost` names files that
 * the archive promises but this copy does not hold, or holds damaged.
 */
export function reportText(archive, lost = { missing: [], damaged: [] }) {
  const { graph, report } = archive;
  const { totals, problems } = summarize(graph);
  const lines = ['WHAT IS IN THIS ARCHIVE, AND WHAT IS NOT', '========================================', ''];
  const gone = lost.missing.length + lost.damaged.length;
  if (gone) {
    lines.push(`THIS COPY IS NOT WHOLE: ${gone} OF THE FILES BELOW ARE MISSING OR DAMAGED IN IT.`, 'Use another copy of the archive if you have one.', '');
    for (const [title, paths] of [['MISSING FROM THIS COPY', lost.missing], ['DAMAGED IN THIS COPY', lost.damaged]]) {
      if (paths.length) lines.push(`${title} (${paths.length})`, '', ...paths.map((path) => `- ${path}`), '');
    }
    lines.push('WHAT THE ARCHIVE HELD WHEN IT WAS MADE', '');
  }
  for (const { path, reason } of archive.losses?.index || []) lines.push(`The index ${path} of an earlier copy was damaged (${reason}), so some of what follows may be incomplete.`, '');
  if (report?.from_google) {
    lines.push('                 Google returned   In this archive');
    for (const [key, label] of [['courses', 'Courses'], ['topics', 'Topics'], ['items', 'Items'], ['attachments', 'Attachments']]) {
      lines.push(`${label.padEnd(17)}${String(report.from_google[key]).padStart(15)}${String(report.in_archive[key]).padStart(18)}`);
    }
    lines.push('', report.counts_match ? 'The counts match.' : 'THE COUNTS DO NOT MATCH. Please run the archive again.', '');
  }
  lines.push(
    `Saved: ${totals.complete + totals.folder}`, `Partly saved: ${totals.partial}`, `Link only: ${totals.link_only}`,
    `Not saved: ${totals.failed}`, `Not downloaded: ${totals.not_asked + totals.pending}`, ''
  );
  const bad = (report?.lists || []).filter((l) => l.state === 'failed' || l.state === 'partial');
  if (bad.length) {
    lines.push('LISTS THAT GOOGLE DID NOT RETURN IN FULL', '');
    for (const l of bad) lines.push(`- ${l.list} in “${l.course}”: ${l.state === 'failed' ? 'nothing was read' : `only ${l.count} were read`}. ${l.reason}`, ...(l.help ? [`  ${l.help}`] : []));
    lines.push('');
  }
  const left = (report?.lists || []).filter((l) => l.state === 'not_asked');
  if (left.length) lines.push('NOT PART OF THIS ARCHIVE', '', ...left.map((l) => `- ${l.list} in “${l.course}”: ${l.reason}`), '');
  for (const state of ['failed', 'partial', 'not_asked', 'pending', 'link_only']) {
    const group = problems.filter((p) => p.state === state);
    if (!group.length) continue;
    lines.push(`${WORDS[state]} (${group.length})`, '');
    for (const p of group) {
      lines.push(`- ${p.name}`, `  In: ${[p.course, p.topic, p.item].join(' > ')}`);
      if (p.reason) lines.push(`  Why: ${p.reason}`);
      if (p.help) lines.push(`  What you can do: ${p.help}`);
      if (p.url) lines.push(`  Link: ${p.url}`);
    }
    lines.push('');
  }
  lines.push('WHAT GOOGLE DOES NOT GIVE TO ANY APP', '', ...(report?.google_limits || GOOGLE_LIMITS).map((l) => `- ${l}`), '');
  return lines.join('\r\n');
}
