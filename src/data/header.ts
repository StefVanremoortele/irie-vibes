import { join } from 'node:path';
import siteData from '../../content/site.json';
import homeData from '../../content/home.json';
import { existingAssetUrl } from '../lib/assets';

/**
 * Screens at least this wide show the wide-screen header banner and use the wide
 * hero offsets. CSS media queries can't read variables: global.css repeats 900px.
 */
export const WIDE_MIN = 900;

/** Used when a banner can't be measured: the old fixed header end (15.3% of the width). */
const FALLBACK_END = 15.3;

type Assets = { headerBanner?: string; headerBannerWide?: string };
const assets = siteData.assets as Assets;

function localFile(path: string): string | undefined {
  if (/^https?:\/\//i.test(path)) return undefined;
  let url = '/' + path.replace(/^\/+/, '').split('?')[0];
  try {
    url = decodeURI(url);
  } catch {
    // keep as is
  }
  return join(process.cwd(), 'public', url);
}

/**
 * Where the banner's solid part ends, as a percentage of its width: the header ends
 * there, and the transparent part below (the roots) hangs over the page. Counts rows
 * from the top while nearly the whole row is opaque. An image without transparency
 * ends at its bottom.
 */
async function solidEnd(path: string | undefined): Promise<number | undefined> {
  const file = path && localFile(path);
  if (!file) return undefined;
  try {
    const { default: sharp } = await import('sharp');
    const { data, info } = await sharp(file).ensureAlpha().extractChannel(3).raw().toBuffer({ resolveWithObject: true });
    const { width, height } = info;
    let rows = 0;
    for (; rows < height; rows++) {
      let opaque = 0;
      const start = rows * width;
      for (let x = 0; x < width; x++) if (data[start + x] >= 200) opaque++;
      if (opaque < width * 0.98) break;
    }
    return rows ? Math.round((rows / width) * 10000) / 100 : undefined;
  } catch (error) {
    console.warn(`[header] could not measure ${path}: ${(error as Error).message}`);
    return undefined;
  }
}

const smallUrl = existingAssetUrl(assets.headerBanner, 'Site settings → Header banner');
const wideUrl = existingAssetUrl(assets.headerBannerWide, 'Site settings → Header banner (wide screens)');
const smallEnd = (smallUrl && (await solidEnd(assets.headerBanner))) || FALLBACK_END;
const wideEnd = (wideUrl && (await solidEnd(assets.headerBannerWide))) || smallEnd;

/**
 * The header banner per screen size. With only one banner set it is used on every
 * screen; with only the wide one, small screens get that one too.
 */
export const headerBanner = {
  small: smallUrl ?? wideUrl ?? '',
  /** Undefined when small and wide screens show the same image. */
  wide: smallUrl && wideUrl ? wideUrl : undefined,
  /** Header height in vw: the solid part of each banner. */
  smallEnd: smallUrl ? smallEnd : wideEnd,
  wideEnd: wideUrl ? wideEnd : smallEnd,
  usesHomeHero: false,
};

// The Home hero can fill an empty header on the homepage only. Keep the
// Site settings banners first so a page image never overrides a valid banner.
const homeUrl = !smallUrl && !wideUrl && homeData.showHero !== false
  ? existingAssetUrl(homeData.hero, 'Home → Hero image')
  : undefined;
const homeEnd = (homeUrl && (await solidEnd(homeData.hero))) || FALLBACK_END;
const homeBanner = homeUrl
  ? { small: homeUrl, wide: undefined, smallEnd: homeEnd, wideEnd: homeEnd, usesHomeHero: true }
  : undefined;

export function headerBannerFor(path: string) {
  return (path === '/' || path === '') && homeBanner ? homeBanner : headerBanner;
}
