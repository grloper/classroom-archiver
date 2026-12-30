# Changelog

## v2.1.2 - Safer Archives, Sturdier Sharing

### Sharing

- A share link that a chat cut, broke or wrote its own way now opens if it can,
  and otherwise says that it is not whole.
- The Share window makes a link to an uploaded copy, after trying that it opens.
  GitHub and Dropbox addresses work as they are copied from the browser.
- What is shared is now a fixed list of fields, so nothing new can slip in.

### Safety

- The page runs only its own scripts and Google's sign-in, and not inside
  another website.
- Links name the site that they lead to. “Open in Classroom” is only for Classroom.
- Archives that would unpack out of all proportion to their size are refused.
- Continuing from an earlier `.zip` uses a file only if Google's checksum is the same.
  Google gives none for its own documents, so continue only from a `.zip` you made.
- What a teacher gave only to some students is left out of what is shared.
- A linked site that never stops sending no longer keeps the archive from ending.
- Drive files are also found behind download addresses and behind links copied out of
  Docs or Gmail; these were kept as plain links before.
- Drive files that a teacher only wrote into the title or text of a post are saved too,
  with the note “Linked in the text”. They stay out of copies made for sharing, because
  the class may not be allowed to open them.
- The local server answers its own page only, opens documents but not programs,
  and the sign-in of the local engine accepts only the answer to its own question.
  Update if you use the local engine.
- The local engine no longer lets two attachments of one name overwrite each other,
  can save long names in every language, and keeps its sign-in and grades readable
  for their owner only.
- Three packages that the local engine no longer used are gone, and the others have every known fix.
- Every pull request is checked with npm audit, OSV-Scanner, retire.js, Semgrep,
  gitleaks and OWASP ZAP.

## v2.1.1 - Comfortable on a Phone

- The page was wider than a phone's screen, because the buttons of an open
  archive did not fit. The browser zoomed out and the page slid sideways.
- On a phone the archive now opens on the list of classes, then shows one class
  at a time, with a topic menu. The phone's Back button goes one step back:
  from a file to its class, from a class to the list.
- One page scrolls, not boxes inside it. Long text starts with a few lines.
- Buttons are large enough for a finger, fields no longer make an iPhone zoom,
  and files open over the whole screen. Pinch to zoom still works.
- Opening the demo no longer traps the Back button.
- The view on a computer is unchanged.

## v2.1.0 - Complete, Checked, Repeatable Archives

### Fixed: data that used to go missing without a word

- One failed page of a list emptied the whole course. Now what was read is kept,
  the list is tried again, and the report names it if Google still refuses.
- Items whose topic could not be read vanished. They are now under
  “Topic name not available”.
- Two files with the same name in one item overwrote each other.
- “Too many requests” answers and dropped connections were treated as final.
  They are now retried, and a dropped download continues where it stopped.
- A sign-in that ended after an hour ended the run. The page now asks for one
  click and goes on, and refuses to go on as a different person.
- Links and videos were counted as downloaded files.
- Submission videos, Gemini Gems, NotebookLM notebooks and kinds Google adds
  later were dropped (also in the local engine).

### Added

- A report in the app and in `REPORT.txt`: what Google returned, what is in the
  archive, and every item that is not, with the reason and what to do.
- **Try the failed again**, **Stop** / **Continue**, and continuing from an
  earlier `.zip`, all without downloading again what is already saved.
- Grades, answers, question choices, rubrics, drafts for teachers, files inside linked folders, Google’s own raw answers, and an Office
  copy beside each Docs and Slides PDF.
- A SHA-256 for every file, checked when the `.zip` is written and when opened. A
  cut or damaged `.zip` still opens if its index survived, and says exactly what
  is missing.
- The same classroom always gives the same names, order and content.
- `.zip` files larger than 4 GB. JSZip is no longer loaded from the network.

### Safer

- Saved files that contain web code are never run inside the page.
- Share links leave out grades, your own work, drafts and your account. **Download
  a copy for sharing** does the same for a `.zip` with files.
- Leaving the page asks first when an archive was not saved yet.

## v2.0.0 - Zero-Setup Web App

- Added a static, no-build **web app** in `web/` that runs entirely in the browser
  and deploys to GitHub Pages — back up, browse, and share Google Classroom with
  no install and no terminal.
- Separated the app into three clean layers: **Scraper Engine** (`web/src/scraper`,
  browser-side Google Identity Services auth + Classroom/Drive REST), **Export/Import
  Serializer** (`web/src/archive`, one-click `.zip`/`.json` and share links), and
  **UI Dashboard** (`web/src/ui`, a searchable, filterable, light/dark viewer).
- Replaced the Desktop-OAuth + loopback + JSON-upload flow with one-click
  "Sign in with Google" (no client secret, no local server).
- Added drag-and-drop import of `.zip`/`.json`/`master_index.json`, load-from-URL,
  inline share links, and a live demo that needs no login.
- Kept full data-model compatibility: the web app reads and writes the same
  `master_index.json` graph as the local engine.
- Added a GitHub Pages deploy workflow, dependency-free unit tests, a `check:web`
  syntax gate, a local preview server (`npm run web`), and new docs
  (`docs/web-app-guide.md`, `docs/refactor-strategy.md`).
- The original local engine and `caxa` executables are unchanged and remain the
  advanced/bulk-download path.

## v1.1.0 - Standalone Release UX

- Added a clean staged standalone build command for local executable builds.
- Fixed packaged UI actions so they launch the bundled crawler engine.
- Added dashboard OAuth credential status and JSON upload.
- Added a no-coding user guide for first run, auth, downloads, output, and troubleshooting.
- Updated release automation to publish executables with the user guide as release notes.

## v0.1.1 - Production Workflow Hardening

- Added production selective-download UI implementation prompt.
- Added CI, CodeQL, release, Dependabot, and compliance validation configuration.
- Added environment and promotion documentation.
- Locked local API host to `127.0.0.1` by default.

## v0.1.0 - Initial Public Release

- Added API-first Google Classroom crawler.
- Added Google OAuth desktop flow with localhost callback.
- Added Drive download/export support for Docs, Slides, Sheets, Drawings, binary files, and references.
- Added SQLite metadata storage and JSON archive export.
- Added resumable engine command with preflight checks.
- Added local API foundation for future UI work.
- Added sanitizer, tests, release checklist, and privacy-safe public docs.
