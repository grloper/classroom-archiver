const PART_SIZE = 8 * 1024 * 1024;

/**
 * Everything a stream gives, as a Blob. Finished parts become Blobs of their
 * own, which the browser can move out of memory. `watch` hears how many bytes
 * there were so far; an error from it ends the reading and is the one thrown.
 */
export async function drain(stream, watch = () => {}) {
  const parts = [];
  let chunks = [];
  let pending = 0;
  let bytes = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      watch(bytes);
      chunks.push(value);
      pending += value.length;
      if (pending >= PART_SIZE) {
        parts.push(new Blob(chunks));
        chunks = [];
        pending = 0;
      }
    }
  } catch (err) {
    reader.cancel().catch(() => {});
    throw err;
  }
  return new Blob([...parts, ...chunks]);
}
