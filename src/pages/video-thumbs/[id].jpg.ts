import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { APIRoute, GetStaticPaths } from 'astro';
import sharp from 'sharp';
import { videoIds } from '../../data/videos';

// YouTube thumbnails, fetched at build time and served from this site, so a
// video's preview image doesn't contact Google before the visitor clicks play
// (components/ClickToLoad.astro). Each is downloaded once and cached; if
// YouTube can't be reached, a plain dark tile stands in until a later build.
const CACHE = join(process.cwd(), 'node_modules', '.cache', 'irie-video-thumbs');
const WIDTH = 960;

export const getStaticPaths = (() => videoIds.map((id) => ({ params: { id } }))) satisfies GetStaticPaths;

async function download(id: string): Promise<Buffer | undefined> {
  // maxresdefault is missing for some (older or low-res) videos; hqdefault always exists.
  for (const name of ['maxresdefault', 'hqdefault']) {
    try {
      const response = await fetch(`https://i.ytimg.com/vi/${id}/${name}.jpg`, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) continue;
      const image = sharp(Buffer.from(await response.arrayBuffer()));
      // hqdefault is 4:3 with black bars; cropping to 16:9 removes them.
      return await image.resize({ width: WIDTH, height: Math.round((WIDTH * 9) / 16), fit: 'cover' }).jpeg({ quality: 80, mozjpeg: true }).toBuffer();
    } catch {
      // try the next size, then the cache
    }
  }
  return undefined;
}

async function thumbnail(id: string): Promise<Buffer> {
  const cached = join(CACHE, `${id}.jpg`);
  const previous = await readFile(cached).catch(() => undefined);
  if (previous) return previous;
  const fresh = await download(id);
  if (fresh) {
    await mkdir(CACHE, { recursive: true });
    await writeFile(cached, fresh).catch(() => {});
    return fresh;
  }
  // Not cached, so the next build tries YouTube again.
  return sharp({ create: { width: 16, height: 9, channels: 3, background: '#0b0d0b' } }).jpeg().toBuffer();
}

export const GET: APIRoute = async ({ params }) =>
  new Response(new Uint8Array(await thumbnail(String(params.id))), { headers: { 'Content-Type': 'image/jpeg' } });
