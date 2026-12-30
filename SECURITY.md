# Security

## Telling us about a problem

Please do not open a public issue for a security problem. Use **Security → Report a
vulnerability** on this repository's page, and use made-up data in your example. If that
button is not there, open an issue that only asks how to reach us privately.

## What the web app protects

- It has no server. An archive is read and shown in your browser only.
- Archives, share links and class items can come from anyone, so they are shown as
  text and files, never run. A content security policy allows only the app's own
  scripts and Google's sign-in.
- The sign-in is kept in memory only, for an hour at most, with read-only permissions.
- What is shared leaves out grades, your own work, drafts and your account.

## What it cannot protect

- **A share link holds its content.** Whoever has the link can read it and pass it on.
  It cannot be taken back.
- **The content of an archive from somebody else is theirs.** It can say anything and
  link to anywhere. Look at the site that a link names before you sign in there.
- **All sites under one `github.io` name share one browser storage.** Host the app under
  an account whose other pages you trust. The only things stored are the theme and the
  Client ID.
- **Saving a class asks the sites that its items link to** for the files behind those
  links, so those sites can see that somebody asked.
- **The local server trusts everything that runs on your computer.** Other websites cannot
  reach it, but programs can, also those of other people who are signed in to the same
  computer. Stop it when you are done, and leave `API_HOST` at `127.0.0.1`.
- **Continue only from a `.zip` that you made.** Google gives no checksum for its own
  documents, so a changed copy of one in an earlier `.zip` cannot be told from the real one.
