import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';

const JUST_CONTENT = new Set([
  '.pdf', '.docx', '.pptx', '.xlsx', '.odt', '.ods', '.odp', '.rtf', '.txt', '.md', '.csv', '.json', '.epub',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.heic', '.mp3', '.m4a', '.wav', '.ogg', '.mp4', '.m4v', '.mov', '.webm'
]);

/**
 * What to run to open a saved file. Anyone in a class can attach a program, so
 * only documents, pictures and recordings are opened; for the rest, the folder.
 *
 * Names come from the class too. They are handed over beside the command and
 * never written into it, because the command shell of Windows reads more
 * characters as quotes than one would think.
 */
export function openCommand(file, platform = process.platform) {
  const content = JUST_CONTENT.has(path.extname(file).toLowerCase());
  const target = content ? file : path.dirname(file);
  if (platform === 'win32') {
    return { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', 'Invoke-Item -LiteralPath $env:ARCHIVE_FILE'], env: { ARCHIVE_FILE: target } };
  }
  // A folder can be a program or a project on a Mac, so the file is shown in it instead.
  if (platform === 'darwin') return { command: '/usr/bin/open', args: content ? [file] : ['-R', file], env: {} };
  return { command: 'xdg-open', args: [target], env: {} };
}

export function openFile(file) {
  const { command, args, env } = openCommand(file);
  return new Promise((resolve, reject) => {
    // PowerShell needs the console that `detached` would take away.
    const child = spawn(command, args, { detached: process.platform !== 'win32', stdio: 'ignore', windowsHide: true, env: { ...process.env, ...env } });
    child.once('error', (error) => reject(error.code === 'ENOENT' ? new Error(`This computer has no ${command}, so the file cannot be opened from here. It is at ${file}`) : error));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}
