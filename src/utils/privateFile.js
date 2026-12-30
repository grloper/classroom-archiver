import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';

/** For sign-ins and keys: only the person who runs the program may read the file. */
export async function writePrivateJson(file, data) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  // A new file in its place, so that nobody still holds the old one open.
  const fresh = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(fresh, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(fresh, file);
  } catch (error) {
    await rm(fresh, { force: true });
    throw error;
  }
}

/** Earlier versions left the sign-in, the browser profile and the grades readable for everyone on the computer. */
export async function closePrivateFiles({ rootDir, paths, session, google }) {
  const close = (target, mode) => target && chmod(target, mode).catch(() => {}); // It may not exist yet, or be on a disk without permissions.
  for (const dir of [paths.sessionsDir, paths.credentialsDir, paths.outputRoot, paths.logsDir, path.dirname(paths.dbPath)]) {
    // A folder that the person chose elsewhere may hold other things too.
    if (rootDir && dir?.startsWith(rootDir + path.sep)) await close(dir, 0o700);
  }
  for (const file of [google?.tokenPath, google?.applicationCredentials, session?.storageStateFile, paths.dbPath]) await close(file, 0o600);
}
