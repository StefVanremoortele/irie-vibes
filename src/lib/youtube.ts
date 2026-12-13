// YouTube helpers. Videos are shown click-to-load (components/ClickToLoad.astro):
// nothing is fetched from YouTube until the visitor presses play.

/**
 * The video ID from a YouTube watch, share (youtu.be) or embed URL.
 * Returns undefined for empty or unrecognised input so callers can just hide the player.
 */
export function youtubeId(url: string | null | undefined): string | undefined {
  if (!url?.trim()) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return undefined;
  }
  const id = parsed.searchParams.get('v') || parsed.pathname.split('/').filter(Boolean).pop();
  return id && /^[\w-]{6,20}$/.test(id) ? id : undefined;
}

/** Privacy-friendly player URL; autoplay because the visitor already clicked play. */
export function youtubePlayerUrl(id: string): string {
  return `https://www.youtube-nocookie.com/embed/${encodeURIComponent(id)}?autoplay=1`;
}

export function youtubeWatchUrl(id: string): string {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;
}

/** The thumbnail, fetched at build time and served from this site (pages/video-thumbs). */
export function youtubeThumbUrl(id: string): string {
  return `/video-thumbs/${encodeURIComponent(id)}.jpg`;
}
