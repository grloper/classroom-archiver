/**
 * A made-up Google: Classroom + Drive with every kind of content and every
 * kind of trouble the archiver has to survive. No real people, no real files.
 *
 * `answer(url, { method, headers, attempt })` is a pure function of its
 * arguments, so the same requests always meet the same trouble. `attempt`
 * counts how often this exact request was made. It runs in Node tests and in
 * the browser test page, unchanged.
 */

const enc = new TextEncoder();
const CLASSROOM = 'https://classroom.googleapis.com/v1';
const DRIVE = 'https://www.googleapis.com/drive/v3';
const G = 'application/vnd.google-apps.';
export const ME = 'student-1';

const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (bytes) => hex(await crypto.subtle.digest('SHA-256', bytes));

// ---------- files ----------

function pdf(text) {
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 420 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    `<</Length ${text.length + 62}>>stream\n0 0.5 0.4 rg 30 40 200 30 re f\nBT /F1 18 Tf 30 100 Td (${text}) Tj ET\nendstream`,
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'
  ];
  let out = '%PDF-1.4\n';
  const at = objects.map((o, i) => { const p = out.length; out += `${i + 1} 0 obj${o}endobj\n`; return p; });
  const xref = out.length;
  out += `xref\n0 6\n0000000000 65535 f \n${at.map((p) => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}`;
  return enc.encode(`${out}trailer<</Size 6/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`);
}

/** Repeatable bytes that do not compress and differ for every seed. */
function noise(seed, size) {
  const bytes = new Uint8Array(size);
  let x = [...seed].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619), 2166136261) >>> 0 || 1;
  for (let i = 0; i < size; i += 1) {
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
    bytes[i] = x & 255;
  }
  return bytes;
}

const blob = (name, mimeType, bytes, extra = {}) => ({ name, mimeType, bytes, ...extra });
const doc = (name, kind, extra = {}) => ({ name, mimeType: G + kind, ...extra });
const id = (name) => `file-${name}-0000000000000`;

const LONG = `${'סיכום ארוך מאוד של כל החומר לבגרות '.repeat(9)}סוף.pdf`;

const files = {
  worksheet: blob('דף עבודה.pdf', 'application/pdf', pdf('Worksheet')),
  gdoc: doc('שיעור 1.5 סיכום', 'document'),
  slides: doc('מצגת: תאים / פרק 1', 'presentation'),
  sheet: doc('ציונים', 'spreadsheet'),
  drawing: doc('תרשים', 'drawing'),
  jam: doc('לוח', 'jam'),
  script: doc('סקריפט', 'script'),
  vid: doc('סרטון כיתה', 'vid'),
  site: doc('אתר הכיתה', 'site'),
  driveform: doc('טופס בדרייב', 'form'),
  mystery: doc('סוג חדש', 'hologram'),
  // Same names, and names that are one file on Windows.
  same1: blob('חומר.pdf', 'application/pdf', pdf('Same name, first')),
  same2: blob('חומר.pdf', 'application/pdf', pdf('Same name, second')),
  same3: blob('חומר.pdf', 'application/pdf', pdf('Same name, third')),
  caseA: blob('Notes.TXT', 'text/plain', enc.encode('upper')),
  caseB: blob('notes.txt', 'text/plain', enc.encode('lower')),
  // Names that break disks.
  long: blob(LONG, 'application/pdf', pdf('Long name')),
  long2: blob(LONG.replace('סוף', 'סוף אחר'), 'application/pdf', pdf('Long name, second')),
  reserved: blob('CON.pdf', 'application/pdf', pdf('Reserved name')),
  dots: blob('..', 'text/plain', enc.encode('dots')),
  emoji: blob('👩‍🔬🧬 ניסוי 🇮🇱.png', 'image/png', noise('emoji', 900)),
  tricky: blob('files/בפנים\u202Egpj.txt', 'text/plain', enc.encode('direction mark and slash')),
  noext: blob('תמונה בלי סיומת', 'image/jpeg', noise('noext', 700)),
  empty: blob('ריק.txt', 'text/plain', new Uint8Array(0)),
  innerzip: blob('גיבוי.zip', 'application/zip', noise('innerzip', 1200)),
  manifest: blob('manifest.json', 'application/json', enc.encode('{"not":"the archive manifest"}')),
  html: blob('page.html', 'text/html', enc.encode('<h1>hi</h1><script>window.parent.hacked = true</script>')),
  big: blob('הקלטה.mp4', 'video/mp4', noise('big', 3_000_000), { trouble: 'drop-midway' }),
  // Trouble that passes.
  flaky500: blob('שגיאת שרת.pdf', 'application/pdf', pdf('After a 500'), { trouble: '500-twice' }),
  limited: blob('מכסה.pdf', 'application/pdf', pdf('After a 403 rate limit'), { trouble: 'rate-403' }),
  limited429: blob('מכסה 2.pdf', 'application/pdf', pdf('After a 429'), { trouble: 'rate-429' }),
  offline: blob('ניתוק.pdf', 'application/pdf', pdf('After a dropped connection'), { trouble: 'network' }),
  corrupt: blob('נפגם בדרך.pdf', 'application/pdf', pdf('Arrived damaged once'), { trouble: 'corrupt-once' }),
  // Trouble that stays.
  forbidden: { trouble: 'forbidden' },
  deleted: { trouble: 'missing' },
  nodownload: blob('לצפייה בלבד.pdf', 'application/pdf', pdf('x'), { canDownload: false }),
  nodownloadDoc: doc('מסמך לצפייה בלבד', 'document', { canDownload: false }),
  virus: blob('חשוד.exe', 'application/x-msdownload', noise('virus', 300), { trouble: 'abusive' }),
  popular: blob('פופולרי.pdf', 'application/pdf', pdf('x'), { trouble: 'download-quota' }),
  alwaysCorrupt: blob('תמיד פגום.pdf', 'application/pdf', pdf('x'), { trouble: 'corrupt-always' }),
  hugeDoc: doc('ספר שלם', 'document', { tooBig: ['pdf', 'wordprocessingml'] }),
  halfDoc: doc('מסמך עם תמונות', 'document', { tooBig: ['wordprocessingml'] }),
  byDownload: blob('הורדה.pdf', 'application/pdf', pdf('Behind a download address')),
  byRedirect: blob('מתוך מסמך.pdf', 'application/pdf', pdf('Behind a redirect')),
  inText: doc('מסמך שכתוב בהודעה', 'document'),
  inText2: blob('קובץ שכתוב בהודעה.pdf', 'application/pdf', pdf('Written in the text')),
  // Links to other files.
  keyed: blob('קובץ ישן.pdf', 'application/pdf', pdf('Needs a resource key'), { resourceKey: '0-abcKEY' }),
  shortcut: { name: 'קיצור', mimeType: `${G}shortcut`, target: 'worksheet' },
  shortcutBlocked: { name: 'קיצור חסום', mimeType: `${G}shortcut`, target: 'forbidden' },
  folder: { name: 'תיקיית השיעור', mimeType: `${G}folder`, children: ['same1', 'same2', 'gdoc', 'subfolder', 'forbiddenChild', 'loop'] },
  subfolder: { name: 'תת תיקייה', mimeType: `${G}folder`, children: ['caseA', 'caseB', 'emptyFolder'] },
  emptyFolder: { name: 'ריקה', mimeType: `${G}folder`, children: [] },
  loop: { name: 'חזרה להתחלה', mimeType: `${G}shortcut`, target: 'folder' },
  forbiddenChild: { name: 'ילד חסום', mimeType: 'application/pdf', trouble: 'forbidden' },
  mine: blob('העבודה שלי.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', noise('mine', 2000))
};

// ---------- classroom ----------

const drive = (key, extra = {}) => ({
  driveFile: { driveFile: { id: id(key), title: files[key].name || 'קובץ', alternateLink: `https://drive.google.com/file/d/${id(key)}/view`, ...extra }, shareMode: 'VIEW' }
});
const time = (n) => new Date(Date.UTC(2026, 0, 1, 8, 0, n * 60)).toISOString();

const many = Array.from({ length: 57 }, (_, i) => ({
  id: `m${String(i).padStart(3, '0')}`, title: i % 3 ? 'תרגיל' : `תרגיל ${i}`, description: `הוראות לתרגיל ${i}\nשורה שנייה עם “מרכאות” ו־🧪`,
  topicId: ['t1', 't2', 't3'][i % 3], creationTime: time(Math.floor(i / 2)), updateTime: time(100 - i), state: 'PUBLISHED', workType: 'ASSIGNMENT',
  alternateLink: `https://classroom.google.com/c/course-1/a/${i}`, materials: i % 5 === 0 ? [drive('same1'), drive('same2')] : undefined
}));

const bio = {
  course: { id: '1', name: 'ביולוגיה י״א 🧬', section: 'כיתה 3', room: '12', ownerId: 'teacher-1', courseState: 'ACTIVE', creationTime: time(0), description: 'שורה\nועוד שורה' },
  topic: [
    { topicId: 't1', name: 'תאים' }, { topicId: 't2', name: 'גנטיקה' }, { topicId: 't3', name: 'תאים' }, { topicId: 't4', name: 'נושא ריק' }
  ],
  courseWork: [
    ...many,
    {
      id: 'w-all', title: 'כל סוגי הקבצים', topicId: 't1', creationTime: time(500), updateTime: time(500), workType: 'ASSIGNMENT', maxPoints: 100,
      dueDate: { year: 2026, month: 2, day: 3 }, dueTime: { hours: 21, minutes: 59 },
      materials: [
        ...['worksheet', 'gdoc', 'slides', 'sheet', 'drawing', 'jam', 'script', 'vid', 'site', 'driveform', 'mystery',
          'same1', 'same2', 'same3', 'same1', 'caseA', 'caseB', 'long', 'long2', 'reserved', 'dots', 'emoji', 'tricky', 'noext', 'empty',
          'innerzip', 'manifest', 'html', 'big', 'shortcut', 'folder'].map((k) => drive(k)),
        { link: { url: `https://drive.google.com/file/d/${id('keyed')}/view?usp=sharing&resourcekey=0-abcKEY`, title: 'קובץ ישן עם מפתח' } },
        { link: { url: 'https://files.example/syllabus.pdf', title: 'סילבוס' } },
        { link: { url: 'https://site.example/article', title: 'כתבה' } },
        { link: { url: 'https://blocked.example/x?id=abcdefghijklmnopqrstuvwxyz', title: 'אתר שאינו דרייב' } },
        { youtubeVideo: { id: 'vid123', title: 'שיעור מצולם', alternateLink: 'https://www.youtube.com/watch?v=vid123' } },
        { form: { formUrl: 'https://docs.google.com/forms/d/e/form1/viewform', title: 'שאלון' } },
        { gem: { id: 'gem1', title: 'עוזר לביולוגיה', url: 'https://gemini.google.com/gem/gem1' } },
        { notebook: { id: 'nb1', title: 'מחברת מקורות', url: 'https://notebooklm.google.com/notebook/nb1' } },
        { hologram: { id: 'h1', title: 'משהו מהעתיד', url: 'https://classroom.google.com/h1' } }
      ]
    },
    {
      id: 'w-trouble', title: 'קבצים בעייתיים', topicId: 't2', creationTime: time(499), updateTime: time(499), workType: 'ASSIGNMENT',
      materials: ['flaky500', 'limited', 'limited429', 'offline', 'corrupt', 'forbidden', 'deleted', 'nodownload', 'nodownloadDoc',
        'virus', 'popular', 'alwaysCorrupt', 'hugeDoc', 'halfDoc', 'shortcutBlocked'].map((k) => drive(k))
    },
    { id: 'q-short', title: 'שאלה פתוחה', creationTime: time(498), workType: 'SHORT_ANSWER_QUESTION' },
    { id: 'q-multi', title: 'שאלה סגורה', creationTime: time(498), workType: 'MULTIPLE_CHOICE_QUESTION', multipleChoiceQuestion: { choices: ['מיטוזה', 'מיוזה'] } }
  ],
  courseWorkMaterial: [
    { id: 'mat1', title: 'תרגיל', topicId: 't1', creationTime: time(3), materials: [drive('worksheet')] },
    { id: 'mat2', title: '', creationTime: time(4) },
    { // Files at Google that are not attached as files.
      id: 'mat3', title: 'קבצים מאחורי קישורים', creationTime: time(5),
      description: `קראו לפני השיעור (https://docs.google.com/document/d/${id('inText')}/edit?usp=sharing), ואז drive.google.com/open?id=${id('inText2')}.\n` +
        `שוב אותו קובץ: https://docs.google.com/document/d/${id('inText')}/edit וגם https://drive.google.com/file/d/${id('forbidden')}/view!`,
      materials: [
        { link: { url: `https://drive.usercontent.google.com/download?id=${id('byDownload')}&export=download`, title: 'הורדה ישירה' } },
        { link: { url: `https://www.google.com/url?q=${encodeURIComponent(`https://drive.google.com/file/d/${id('byRedirect')}/view`)}&sa=D`, title: 'קישור מתוך מסמך' } }
      ]
    }
  ],
  announcements: Array.from({ length: 23 }, (_, i) => ({
    id: `a${i}`, text: `הודעה ${i} לכיתה\n${'טקסט ארוך של הודעה. '.repeat(i * 20)}סוף ההודעה ${i}`, creationTime: time(i), state: 'PUBLISHED',
    materials: i === 0 ? [drive('emoji')] : undefined
  })),
  studentSubmissions: [
    {
      id: 's1', courseWorkId: 'w-all', userId: ME, state: 'RETURNED', assignedGrade: 92, late: true,
      assignmentSubmission: { attachments: [
        { driveFile: { id: id('mine'), title: 'העבודה שלי.docx', alternateLink: `https://drive.google.com/file/d/${id('mine')}/view` } },
        { youTubeVideo: { id: 'mine1', title: 'הסרטון שלי', alternateLink: 'https://www.youtube.com/watch?v=mine1' } },
        { link: { url: 'https://site.example/mine' } }
      ] }
    },
    { id: 's2', courseWorkId: 'q-short', userId: ME, state: 'TURNED_IN', shortAnswerSubmission: { answer: 'המיטוכונדריה מייצרת אנרגיה' } },
    { id: 's3', courseWorkId: 'q-multi', userId: ME, state: 'TURNED_IN', multipleChoiceSubmission: { answer: 'מיוזה' } },
    { id: 's4', courseWorkId: 'w-gone', userId: ME, state: 'RETURNED', assignmentSubmission: { attachments: [{ driveFile: { id: id('worksheet'), title: 'דף עבודה.pdf' } }] } }
  ]
};

export const rubric = {
  courseId: '1', courseWorkId: 'w-all', id: 'r1',
  criteria: [{ id: 'c1', title: 'דיוק', description: 'מונחים נכונים', levels: [{ id: 'l1', title: 'מלא', points: 10 }, { id: 'l2', title: 'חלקי', points: 5 }] }]
};

const simple = (cid, name, extra = {}, lists = {}) => ({
  course: { id: cid, name, ownerId: 'teacher-1', courseState: 'ACTIVE', ...extra },
  topic: [], courseWork: [], courseWorkMaterial: [], announcements: [], studentSubmissions: [], ...lists
});

export function world() {
  return {
    files,
    courses: [
      bio,
      simple('2', 'מתמטיקה', {}, { courseWork: [{ id: 'x1', title: 'פונקציות', topicId: 'mt', creationTime: time(1), materials: [drive('same3')] }], topic: [{ topicId: 'mt', name: 'חשבון' }] }),
      simple('3', 'מתמטיקה', { courseState: 'ARCHIVED' }, { courseWork: [{ id: 'x1', title: 'פונקציות', topicId: 'mt', creationTime: time(1), materials: [drive('same2')] }], topic: [{ topicId: 'mt', name: 'חשבון' }] }),
      simple('4', 'CON', {}, {}),
      // Announcements are refused for good; topics fail for good while items still name them.
      simple('5', 'היסטוריה', {}, {
        fail: { announcements: 'denied', topic: 'down' },
        announcements: [{ id: 'h', text: 'לא יגיע' }], topic: [{ topicId: 'ht', name: 'מלחמות' }],
        courseWork: [{ id: 'h1', title: 'מאמר', topicId: 'ht', creationTime: time(2), materials: [drive('gdoc')] }, { id: 'h2', title: 'מפה', topicId: 'ht', creationTime: time(1) }]
      }),
      // The third page never arrives.
      simple('6', 'אנגלית', {}, {
        fail: { courseWork: 'page-3' },
        courseWork: Array.from({ length: 45 }, (_, i) => ({ id: `e${i}`, title: `Unit ${i}`, creationTime: time(i) }))
      }),
      // A class this account teaches, with a draft.
      simple('7', 'חוג תכנות', { ownerId: ME }, {
        courseWork: [{ id: 'd1', title: 'טיוטה', state: 'DRAFT', creationTime: time(5) }, { id: 'd2', title: 'פורסם', state: 'PUBLISHED', creationTime: time(4) }]
      })
    ]
  };
}

// ---------- answers ----------

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const error = (status, reason, message = reason, headers) => json({ error: { code: status, message, errors: [{ reason, message }] } }, status, headers);
const networkDown = () => { throw new TypeError('Failed to fetch'); };
const PAGE = 20; // Google may return fewer than asked, whatever pageSize says.

function page(items, url) {
  const start = Number((url.searchParams.get('pageToken') || 'p0').slice(1));
  const next = start + PAGE;
  // Entries can shift while we read, so one is repeated on the next page.
  const from = start ? start - 1 : 0;
  return { items: items.slice(from, next), ...(next < items.length ? { nextPageToken: `p${next}` } : {}), number: start / PAGE + 1 };
}

function lists(w, url, { attempt, healed }) {
  const parts = url.pathname.replace('/v1/', '').split('/');
  if (parts[0] === 'userProfiles') return json({ id: ME, name: { fullName: 'תלמיד לדוגמה' } });
  if (parts.length === 1) {
    const wanted = url.searchParams.getAll('courseStates');
    const p = page(w.courses.map((c) => c.course).filter((c) => !wanted.length || wanted.includes(c.courseState)), url);
    return json({ courses: p.items, nextPageToken: p.nextPageToken });
  }
  const course = w.courses.find((c) => c.course.id === parts[1]);
  if (!course) return error(404, 'notFound');
  if (parts[2] === 'teachers') return json({ teachers: [{ userId: course.course.ownerId, profile: { id: course.course.ownerId, name: { fullName: 'מורה לדוגמה' } } }] });
  if (parts[4] === 'rubrics') { // One class keeps them to its teachers.
    if (course.course.id === '5') return error(403, 'PERMISSION_DENIED', 'The caller does not have permission');
    return json(parts[3] === 'w-all' ? { rubrics: [rubric] } : {});
  }
  const key = parts.length > 4 ? 'studentSubmissions' : { topics: 'topic', courseWorkMaterials: 'courseWorkMaterial' }[parts[2]] || parts[2];
  if (parts.length > 4 && parts[3] !== '-') { // The old one-request-per-assignment form.
    return json({ studentSubmissions: course.studentSubmissions.filter((s) => s.courseWorkId === parts[3]) });
  }
  const wantsDrafts = [...url.searchParams].some(([k, v]) => /States$/.test(k) && v === 'DRAFT');
  if (wantsDrafts && course.course.ownerId !== ME) return error(403, 'PERMISSION_DENIED');
  const items = course[key].filter((i) => wantsDrafts || i.state !== 'DRAFT');
  const p = page(items, url);
  const trouble = healed ? null : course.fail?.[key];
  if (trouble === 'denied') return error(403, 'PERMISSION_DENIED', 'The caller does not have permission');
  if (trouble === 'down') return error(503, 'backendError');
  if (trouble === 'page-3' && p.number === 3) return error(503, 'backendError');
  if (key === 'courseWork' && p.number === 2 && attempt === 0) return error(429, 'rateLimitExceeded'); // Passes on the next try.
  return json({ [key]: p.items, nextPageToken: p.nextPageToken });
}

async function metadata(w, key, sentKeys) {
  const f = w.files[key];
  if (!f || f.trouble === 'missing' || f.trouble === 'forbidden' || (f.resourceKey && !sentKeys.includes(`${id(key)}/${f.resourceKey}`))) {
    return error(404, 'notFound', `File not found: ${id(key)}.`);
  }
  return json({
    id: id(key), name: f.name, mimeType: f.mimeType, modifiedTime: time(7),
    ...(f.bytes ? { size: String(f.bytes.length), sha256Checksum: await sha256(f.bytes) } : {}),
    ...(f.resourceKey ? { resourceKey: f.resourceKey } : {}),
    capabilities: { canDownload: f.canDownload !== false },
    webViewLink: `https://drive.google.com/file/d/${id(key)}/view`,
    ...(f.target ? { shortcutDetails: { targetId: id(f.target), targetMimeType: w.files[f.target].mimeType } } : {}),
    ...(f.tooBig ? { exportLinks: Object.fromEntries(['application/pdf'].map((m) => [m, `https://docs.google.com/export/${key}`])) } : {})
  });
}

function content(f, { attempt, headers, healed }) {
  const whole = () => new Response(f.bytes, { headers: { 'content-type': f.mimeType } });
  const damaged = () => { const b = f.bytes.slice(); b[b.length >> 1] ^= 1; return new Response(b, { headers: { 'content-type': f.mimeType } }); };
  if (healed) return whole();
  switch (f.trouble) {
    case '500-twice': return attempt < 2 ? error(500, 'internalError') : whole();
    case 'rate-403': return attempt < 1 ? error(403, 'userRateLimitExceeded') : whole();
    case 'rate-429': return attempt < 1 ? error(429, 'rateLimitExceeded', 'slow down', { 'retry-after': '1' }) : whole();
    case 'network': return attempt < 1 ? networkDown() : whole();
    case 'corrupt-once': return attempt < 1 ? damaged() : whole();
    case 'corrupt-always': return damaged();
    case 'abusive': return error(403, 'cannotDownloadAbusiveFile');
    case 'download-quota': return error(403, 'downloadQuotaExceeded');
    case 'drop-midway': {
      const from = Number(/bytes=(\d+)-/.exec(headers.get('range') || '')?.[1] || 0);
      if (attempt >= 2) return new Response(f.bytes.slice(from), { status: from ? 206 : 200, headers: { 'content-type': f.mimeType } });
      const end = from + 900_000; // Then the line goes dead.
      let sent = false;
      return new Response(new ReadableStream({
        pull(c) {
          if (sent) c.error(new TypeError('network error'));
          else { c.enqueue(f.bytes.slice(from, end)); sent = true; }
        }
      }), { status: from ? 206 : 200, headers: { 'content-type': f.mimeType } });
    }
    default: return whole();
  }
}

async function driveAnswer(w, url, ctx) {
  const parts = url.pathname.replace('/drive/v3/', '').split('/');
  const sentKeys = ctx.headers.get('x-goog-drive-resource-keys') || '';
  if (parts[0] === 'operations') return json({ name: 'op1', done: true, response: { downloadUri: 'https://www.googleapis.com/drive/v3/vid-content' } });
  if (parts[0] === 'vid-content') return new Response(noise('vid', 5000), { headers: { 'content-type': 'video/mp4' } });
  if (parts.length === 1) {
    const parent = /'file-(\w+)-/.exec(url.searchParams.get('q'))[1];
    const kids = w.files[parent].children;
    const start = Number(url.searchParams.get('pageToken') || 0); // Two per page.
    return json({
      files: kids.slice(start, start + 2).map((k) => ({ id: id(k), name: w.files[k].name, mimeType: w.files[k].mimeType })),
      ...(start + 2 < kids.length ? { nextPageToken: String(start + 2) } : {})
    });
  }
  const key = /^file-(\w+)-/.exec(parts[1])?.[1];
  const f = w.files[key];
  if (ctx.healed && f?.trouble === 'forbidden') { // The owner shared it in the meantime.
    const shared = { ...f, name: f.name || 'שותף עכשיו.pdf', mimeType: 'application/pdf', bytes: pdf('Shared later'), trouble: null };
    return driveAnswer({ files: { ...w.files, [key]: shared } }, url, ctx);
  }
  if (parts[2] === 'export') {
    const mime = url.searchParams.get('mimeType');
    if (f.tooBig?.some((t) => mime.includes(t))) return error(403, 'exportSizeLimitExceeded', 'This file is too large to be exported.');
    const bytes = mime === 'application/pdf' ? pdf(`Exported ${key}`) : enc.encode(`${key} exported as ${mime}`);
    return new Response(bytes, { headers: { 'content-type': mime } });
  }
  if (parts[2] === 'download') return json({ name: 'op1', done: false });
  if (url.searchParams.get('alt') !== 'media') return metadata(w, key, sentKeys);
  if (f.resourceKey && !sentKeys.includes(f.resourceKey)) return error(404, 'notFound');
  if (f.canDownload === false) return error(403, 'cannotDownloadFile');
  return content(f, ctx);
}

/** `healed` is the same school a day later: servers are well and the owner shared the blocked files. */
export async function answer(address, { method = 'GET', headers = new Headers(), attempt = 0, healed = false } = {}) {
  const w = world();
  const url = new URL(address);
  const ctx = { method, headers, attempt, healed };
  if (address.startsWith(CLASSROOM)) return lists(w, url, ctx);
  if (address.startsWith(DRIVE)) return driveAnswer(w, url, ctx);
  if (url.hostname === 'files.example') return new Response(pdf('Syllabus'), { headers: { 'content-type': 'application/pdf' } });
  if (url.hostname === 'site.example') return new Response('<html>login</html>', { headers: { 'content-type': 'text/html' } });
  return networkDown(); // What a browser does with a site that forbids cross-site reading.
}

/** Replaces fetch with the made-up Google. `jitter` changes the order in which answers arrive. */
export function install({ jitter = 0, healed = false, expireAfter = Infinity, target = globalThis, transport } = {}) {
  const real = target.fetch;
  const attempts = new Map();
  const log = [];
  let served = 0;
  const state = { healed, validToken: 'token-1', log, restore: () => { target.fetch = real; } };
  target.fetch = async (input, init = {}) => {
    const url = String(input?.url || input);
    if (!/^https:\/\/([\w-]+\.googleapis\.com|docs\.google\.com|[\w-]+\.example)\//.test(url)) return real.call(target, input, init);
    const headers = new Headers(init.headers);
    const key = `${init.method || 'GET'} ${url}`;
    const attempt = attempts.get(key) || 0;
    log.push(key);
    const spin = noise(`${jitter}${key}${attempt}`, 1)[0];
    if (jitter) await new Promise((r) => { setTimeout(r, spin % 12); });
    if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (/googleapis/.test(url)) {
      served += 1;
      if (served === expireAfter) state.validToken = 'token-2';
      if (headers.get('authorization') !== `Bearer ${state.validToken}`) return error(401, 'authError', 'Invalid Credentials');
    }
    attempts.set(key, attempt + 1);
    return transport ? transport(url, { method: init.method, headers, attempt, healed: state.healed, signal: init.signal }) : answer(url, { method: init.method, headers, attempt, healed: state.healed });
  };
  return state;
}
