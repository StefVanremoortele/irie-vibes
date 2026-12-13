import { band, editions } from './about';
import { home } from './site';
import { youtubeId } from '../lib/youtube';

/** The YouTube aftermovie on Home; undefined when switched off or empty. */
export const aftermovieId = home.showAftermovie ? youtubeId(home.aftermovie?.embedUrl) : undefined;

/** Every YouTube video ID the site shows (for the self-hosted thumbnails). */
export const videoIds: string[] = [
  ...new Set(
    [aftermovieId, ...editions.map((edition) => edition.video), ...band.media.map((item) => item.video)].filter(
      (id): id is string => Boolean(id),
    ),
  ),
];
