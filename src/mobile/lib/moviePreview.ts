// Each open movie owns a file until its tab closes. Clear leftovers from an
// interrupted app session before creating the first file in the next one.
let directory: Promise<FileSystemDirectoryHandle> | undefined;
function previewDirectory() {
  return directory ??= (async () => {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry("movie-previews", { recursive: true }).catch((e) => {
      if (e.name !== "NotFoundError") throw e;
    });
    return root.getDirectoryHandle("movie-previews", { create: true });
  })().catch((e) => { directory = undefined; throw e; });
}

export async function loadMovie(
  path: string,
  chunks: AsyncIterable<{ data: string; received: number; total: number }>,
  signal: AbortSignal,
  onProgress: (percent: number) => void,
) {
  const dir = await previewDirectory();
  const name = crypto.randomUUID() + path.slice(path.lastIndexOf(".")).toLowerCase();
  const handle = await dir.getFileHandle(name, { create: true });
  let url: string | undefined;
  const release = () => {
    if (url) URL.revokeObjectURL(url);
    void dir.removeEntry(name).catch(() => {});
  };
  try {
    const writer = await handle.createWritable();
    try {
      for await (const chunk of chunks) {
        const bytes = Uint8Array.from(atob(chunk.data), (c) => c.charCodeAt(0));
        await writer.write(bytes);
        onProgress(Math.floor(100 * chunk.received / (chunk.total || 1)));
      }
      await writer.close();
    } catch (e) {
      await writer.abort().catch(() => {});
      throw e;
    }
    const file = await handle.getFile();
    signal.throwIfAborted();
    url = URL.createObjectURL(file);
    signal.addEventListener("abort", release, { once: true });
    return url;
  } catch (e) {
    release();
    throw e;
  }
}
