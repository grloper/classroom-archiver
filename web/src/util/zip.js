/**
 * ZIP container (PKWARE APPNOTE 6.3), reading and writing without ever holding
 * the archive in memory.
 *
 * Writing stores files as they are (PDFs, images and Office files are already
 * compressed) and returns a Blob made of the original Blobs, so the browser
 * keeps the bytes on disk. ZIP64 is used where a file, the archive or the file
 * count passes the classic 4 GB / 65,535 limits. This is the approach the
 * client-zip and zip.js libraries take; it replaces JSZip, which builds the
 * whole archive in memory and cannot write ZIP64.
 *
 * Reading uses the central directory and hands out slices of the file. When
 * the directory is missing (a download that was cut short), whatever was
 * written before the cut is still recovered from the local headers.
 *
 * A .zip can come from anyone, so what it unpacks to may not be out of all
 * proportion to its size: a small file must not fill the disk.
 */
import { crc32 } from './checksum.js';
import { drain } from './streams.js';

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const DESCRIPTOR = 0x08074b50;
const END = 0x06054b50;
const END64 = 0x06064b50;
const END64_LOCATOR = 0x07064b50;
const MAX32 = 0xffffffff;
const MAX16 = 0xffff;

function record(size) {
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  let at = 0;
  return {
    bytes,
    u16(v) { view.setUint16(at, v, true); at += 2; return this; },
    u32(v) { view.setUint32(at, v, true); at += 4; return this; },
    u64(v) { view.setBigUint64(at, BigInt(v), true); at += 8; return this; }
  };
}

/** DOS date/time in UTC, so the same archive is byte-identical in every time zone. */
function dosTime(date) {
  const year = Math.min(Math.max(date.getUTCFullYear(), 1980), 2107);
  return {
    time: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1),
    date: ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate()
  };
}

/** entries: [{ name, blob, crc32 }] in the order they should appear. */
export function writeZip(entries, { date = new Date(0) } = {}) {
  const stamp = dosTime(Number.isNaN(date.getTime()) ? new Date(0) : date);
  const parts = [];
  const directory = [];
  let offset = 0;
  let directorySize = 0;

  for (const entry of entries) {
    const name = new TextEncoder().encode(entry.name);
    const size = entry.blob.size;
    const big = size >= MAX32;
    const extra = big ? record(20).u16(1).u16(16).u64(size).u64(size).bytes : new Uint8Array(0);
    const header = record(30)
      .u32(LOCAL).u16(big ? 45 : 20).u16(0x0800).u16(0).u16(stamp.time).u16(stamp.date)
      .u32(entry.crc32).u32(big ? MAX32 : size).u32(big ? MAX32 : size)
      .u16(name.length).u16(extra.length).bytes;
    parts.push(header, name, extra, entry.blob);

    const far = offset >= MAX32;
    const wide = [...(big ? [size, size] : []), ...(far ? [offset] : [])];
    const more = record(wide.length ? 4 + wide.length * 8 : 0);
    if (wide.length) {
      more.u16(1).u16(wide.length * 8);
      wide.forEach((v) => more.u64(v));
    }
    const central = record(46)
      .u32(CENTRAL).u16(45).u16(big || far ? 45 : 20).u16(0x0800).u16(0).u16(stamp.time).u16(stamp.date)
      .u32(entry.crc32).u32(big ? MAX32 : size).u32(big ? MAX32 : size)
      .u16(name.length).u16(more.bytes.length).u16(0).u16(0).u16(0).u32(0)
      .u32(far ? MAX32 : offset).bytes;
    directory.push(central, name, more.bytes);
    directorySize += central.length + name.length + more.bytes.length;
    offset += header.length + name.length + extra.length + size;
  }

  const count = entries.length;
  if (count >= MAX16 || offset >= MAX32 || directorySize >= MAX32) {
    directory.push(
      record(56).u32(END64).u64(44).u16(45).u16(45).u32(0).u32(0)
        .u64(count).u64(count).u64(directorySize).u64(offset).bytes,
      record(20).u32(END64_LOCATOR).u32(0).u64(offset + directorySize).u32(1).bytes
    );
  }
  directory.push(
    record(22).u32(END).u16(0).u16(0).u16(Math.min(count, MAX16)).u16(Math.min(count, MAX16))
      .u32(Math.min(directorySize, MAX32)).u32(Math.min(offset, MAX32)).u16(0).bytes
  );
  return new Blob([...parts, ...directory], { type: 'application/zip' });
}

async function read(blob, start, end) {
  return new DataView(await blob.slice(start, end).arrayBuffer());
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
function decodeName(bytes) {
  try {
    return utf8.decode(bytes);
  } catch {
    return new TextDecoder('latin1').decode(bytes); // Unknown code page: matched by checksum later.
  }
}

/** Replace 0xffffffff placeholders with the 64-bit values from the ZIP64 extra field. */
function widen(view, start, length, fields) {
  for (let at = start; at + 4 <= start + length;) {
    const id = view.getUint16(at, true);
    const size = view.getUint16(at + 2, true);
    if (id === 1) {
      let p = at + 4;
      for (const key of ['size', 'csize', 'offset']) {
        if (fields[key] === MAX32 && p + 8 <= at + 4 + size) {
          fields[key] = Number(view.getBigUint64(p, true));
          p += 8;
        }
      }
    }
    at += 4 + size;
  }
  return fields;
}

/**
 * Returns { entries, truncated }. Each entry: { name, size, crc32, dir,
 * truncated?, blob() }, where blob() gives the unpacked bytes.
 */
export async function readZip(blob) {
  if (blob.size < 4 || (await read(blob, 0, 2)).getUint16(0, true) !== 0x4b50) throw new Error('Not a .zip file.');
  const found = await readDirectory(blob).catch(() => null);
  const truncated = !found;
  const room = { left: Math.max(PLENTY, blob.size * MOST_GROWTH) };
  const entries = (found || (await salvage(blob))).map((e) => ({
    name: e.name.replace(/\\/g, '/'),
    size: e.size,
    crc32: e.crc,
    dir: /[\\/]$/.test(e.name),
    blob: () => extract(blob, e, room)
  }));
  return { entries, truncated };
}

const PLENTY = 256 * 1024 * 1024;
const MOST_GROWTH = 100; // Text shrinks to a tenth, documents and pictures hardly at all.

/** Counts what an entry unpacks to, once, against the room that the whole .zip has. */
function spend(room, entry, bytes) {
  const more = bytes - (entry.spent || 0);
  if (more <= 0) return;
  entry.spent = bytes;
  room.left -= more;
  if (room.left < 0) {
    throw Object.assign(new Error('This .zip was not opened, because it is small and would unpack to an enormous size. An archive made by this app never looks like that.'), { trap: true });
  }
}

async function readDirectory(blob) {
  // Some disks and tools pad a file with zeros; the end record is before them.
  let end = blob.size;
  let tailStart;
  let tail;
  do {
    tailStart = Math.max(0, end - 22 - MAX16);
    tail = await read(blob, tailStart, Math.min(blob.size, end + 22));
    end = tailStart;
  } while (tailStart > 0 && new Uint8Array(tail.buffer).every((b) => b === 0));
  let at = tail.byteLength - 22;
  while (at >= 0 && !(tail.getUint32(at, true) === END && tail.getUint16(at + 20, true) <= tail.byteLength - at - 22)) at -= 1;
  if (at < 0) return null;

  let count = tail.getUint16(at + 10, true);
  let size = tail.getUint32(at + 12, true);
  let offset = tail.getUint32(at + 16, true);
  if (count === MAX16 || size === MAX32 || offset === MAX32) {
    const locatorAt = tailStart + at - 20;
    const locator = await read(blob, Math.max(0, locatorAt), locatorAt + 20);
    if (locatorAt >= 0 && locator.getUint32(0, true) === END64_LOCATOR) {
      const end64At = Number(locator.getBigUint64(8, true));
      const end64 = await read(blob, end64At, end64At + 56);
      if (end64.getUint32(0, true) !== END64) return null;
      count = Number(end64.getBigUint64(32, true));
      size = Number(end64.getBigUint64(40, true));
      offset = Number(end64.getBigUint64(48, true));
    }
  }
  if (offset + size > blob.size) return null;

  const view = await read(blob, offset, offset + size);
  const entries = [];
  for (let p = 0, i = 0; i < count; i += 1) {
    if (view.getUint32(p, true) !== CENTRAL) return null;
    const nameLength = view.getUint16(p + 28, true);
    const extraLength = view.getUint16(p + 30, true);
    const commentLength = view.getUint16(p + 32, true);
    const name = decodeName(new Uint8Array(view.buffer, p + 46, nameLength));
    entries.push({
      name,
      flags: view.getUint16(p + 8, true),
      method: view.getUint16(p + 10, true),
      crc: view.getUint32(p + 16, true),
      ...widen(view, p + 46 + nameLength, extraLength, {
        csize: view.getUint32(p + 20, true),
        size: view.getUint32(p + 24, true),
        offset: view.getUint32(p + 42, true)
      })
    });
    p += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Walk the local headers from the start until the file ends or stops making sense. */
async function salvage(blob) {
  const entries = [];
  let at = 0;
  while (at + 30 <= blob.size) {
    const head = await read(blob, at, at + 30);
    if (head.getUint32(0, true) !== LOCAL) break;
    const flags = head.getUint16(6, true);
    const nameLength = head.getUint16(26, true);
    const extraLength = head.getUint16(28, true);
    const rest = await read(blob, at + 30, at + 30 + nameLength + extraLength);
    if (rest.byteLength < nameLength + extraLength) break;
    const fields = widen(rest, nameLength, extraLength, {
      csize: head.getUint32(18, true),
      size: head.getUint32(22, true)
    });
    const start = at + 30 + nameLength + extraLength;
    let crc = head.getUint32(14, true);
    let next = start + fields.csize;
    if (flags & 8 && !fields.csize) { // Written as a stream: the sizes come after the data.
      const after = await findDescriptor(blob, start);
      if (after) ({ crc, next } = Object.assign(fields, after));
      else next = Object.assign(fields, { csize: blob.size - start + 1 }) && blob.size; // The cut is inside this file.
    }
    entries.push({
      name: decodeName(new Uint8Array(rest.buffer, 0, nameLength)),
      flags,
      method: head.getUint16(8, true),
      offset: at,
      csize: fields.csize,
      size: fields.size,
      crc
    });
    at = next;
  }
  return entries;
}

/** The record after streamed data. It names the length of the data, which tells it from look-alikes. */
async function findDescriptor(blob, start) {
  const STEP = 4 * 1024 * 1024;
  for (let at = start; at < blob.size; at += STEP) {
    const view = await read(blob, at, at + STEP + 26);
    const bytes = new Uint8Array(view.buffer);
    for (let i = bytes.indexOf(0x50); i >= 0 && i < STEP && i + 16 <= bytes.length; i = bytes.indexOf(0x50, i + 1)) {
      if (view.getUint32(i, true) !== DESCRIPTOR) continue;
      const length = at + i - start;
      const crc = view.getUint32(i + 4, true);
      // The long form first: its lower half looks exactly like the short one.
      if (i + 24 <= bytes.length && Number(view.getBigUint64(i + 8, true)) === length) {
        const after = i + 26 <= bytes.length ? view.getUint16(i + 24, true) : 0x4b50;
        if (after === 0x4b50) return { crc, csize: length, size: Number(view.getBigUint64(i + 16, true)), next: at + i + 24 };
      }
      if (view.getUint32(i + 8, true) === length) return { crc, csize: length, size: view.getUint32(i + 12, true), next: at + i + 16 };
    }
  }
  return null;
}

const mustRepack = (message) => Object.assign(new Error(message), { repack: true });

async function extract(blob, entry, room) {
  if (entry.flags & 1) throw mustRepack('it is password-protected');
  const head = await read(blob, entry.offset, entry.offset + 30);
  if (head.byteLength < 30 || head.getUint32(0, true) !== LOCAL) throw new Error('its place in the .zip is damaged');
  const start = entry.offset + 30 + head.getUint16(26, true) + head.getUint16(28, true);
  if (start + entry.csize > blob.size) throw new Error('the .zip was cut off in the middle of it');
  const data = blob.slice(start, start + entry.csize);
  if (entry.method === 0) {
    spend(room, entry, data.size);
    return data;
  }
  if (entry.method !== 8) throw mustRepack('it uses a compression method this app cannot open');
  return drain(data.stream().pipeThrough(new DecompressionStream('deflate-raw')), (bytes) => spend(room, entry, bytes));
}

export { crc32 };
