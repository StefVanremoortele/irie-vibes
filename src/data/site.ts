import type { NavItem, Social } from './types';
import siteData from '../../content/site.json';
import homeData from '../../content/home.json';
import { assetUrl, existingAssetUrl } from '../lib/assets';

const DEFAULT_THEME_COLOR = '#fabc4d';
const DEFAULT_BACKGROUND = '#101510';
const BODY_TEXT = '#dfe4db';

/** WCAG relative luminance of a #rrggbb colour. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** The CMS page background when it's a valid colour other than the default; warns at build when text reads poorly on it. */
function backgroundColor(value: string | undefined): string | undefined {
  const color = value?.trim().toLowerCase();
  if (!color || color === DEFAULT_BACKGROUND) return undefined;
  if (!/^#[0-9a-f]{6}$/.test(color)) {
    console.warn(`[site] Site settings → Page background colour: "${value}" is not a #rrggbb colour; using the default.`);
    return undefined;
  }
  const ratio = contrast(BODY_TEXT, color);
  if (ratio < 4.5) console.warn(`[site] Site settings → Page background colour ${color} has low contrast with the text (${ratio.toFixed(1)}:1, needs 4.5:1).`);
  return color;
}

type HeaderShadow = { enabled?: boolean; height?: number; top?: number | null };
const headerShadow = (siteData as { headerShadow?: HeaderShadow | null }).headerShadow ?? {};
function pixels(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(2000, value)) : fallback;
}

const pageBackground = backgroundColor((siteData as { backgroundColor?: string }).backgroundColor);

/** The CMS theme colour when it's a valid colour other than the default; warns at build when it reads poorly. */
function themeColor(value: string | undefined): string | undefined {
  const color = value?.trim().toLowerCase();
  if (!color || color === DEFAULT_THEME_COLOR) return undefined;
  if (!/^#[0-9a-f]{6}$/.test(color)) {
    console.warn(`[site] Site settings → Theme text colour: "${value}" is not a #rrggbb colour; using the default.`);
    return undefined;
  }
  const ratio = contrast(color, pageBackground ?? DEFAULT_BACKGROUND);
  if (ratio < 4.5) console.warn(`[site] Site settings → Theme text colour ${color} has low contrast on the page background (${ratio.toFixed(1)}:1, needs 4.5:1).`);
  return color;
}

/**
 * Global site configuration — sourced from content/site.json (edited in the
 * CMS as the "Site settings" document).
 */
export const site = {
  headerShadow: {
    enabled: headerShadow.enabled === true,
    height: pixels(headerShadow.height, 40),
    top: typeof headerShadow.top === 'number' && Number.isFinite(headerShadow.top)
      ? `${pixels(headerShadow.top, 0)}px` : 'calc(var(--header-h) - 1px)',
  },
  name: siteData.name,
  organisation: siteData.organisation,
  location: siteData.location,
  email: siteData.email,
  ticketUrl: siteData.ticketUrl,
  // Menu button record animation; on unless switched off in the CMS (still respects reduced motion).
  menuAnimation: (siteData as { menuAnimation?: boolean }).menuAnimation !== false,
  // Menu sound: played the first time per visit the menu opens; undefined when switched off or no file.
  menuSound: (siteData as { menuSound?: boolean }).menuSound === true
    ? existingAssetUrl((siteData as { menuSoundFile?: string }).menuSoundFile, 'Site settings → Menu sound')
    : undefined,
  // Theme text colour (the gold accent); undefined keeps the design default from tokens.css.
  themeColor: themeColor((siteData as { themeColor?: string }).themeColor),
  // Page background; undefined keeps the design default from tokens.css.
  backgroundColor: pageBackground,
  assets: {
    headerBanner: assetUrl(siteData.assets.headerBanner),
    footerBg: assetUrl(siteData.assets.footerBg),
    greenforward: assetUrl(siteData.assets.greenforward),
    // Optional: when empty the ticket button shows the "GET YOUR TICKET" text.
    ticketButton: assetUrl((siteData.assets as { ticketButton?: string }).ticketButton),
    // Optional: when set, replaces the record/hamburger icon of the menu button.
    menuButton: assetUrl((siteData.assets as { menuButton?: string }).menuButton),
  },
};

/** Header navigation (drawer), in CMS order; pages switched off for the burger menu are left out. */
export const nav: NavItem[] = (siteData.nav as NavItem[]).filter((item) => item.showInMenu !== false);

/** Paths with a page of their own (src/pages, the feedback tool, built files). */
const BUILT_IN = new Set(['tickets', 'lineup', 'when', 'where', 'camping', 'drinks', 'kids', 'volunteer', 'about', 'regulations', 'admin', 'feedback', 'changelog', 'assets', '404']);

/**
 * Menu links (in menu order, also those hidden from the burger menu) to a page the site doesn't
 * have yet, e.g. "/socials": each becomes a content page (content/pages/<slug>.json, may not exist
 * yet), built by src/pages/[page].astro and listed under Content pages by src/pages/admin/config.yml.ts.
 */
export const menuPages: { slug: string; label: string }[] = [
  ...new Map(
    (siteData.nav as NavItem[]).flatMap((item) => {
      const slug = /^\/([a-z0-9]+(?:-[a-z0-9]+)*)\/?$/.exec(item.href?.trim() ?? '')?.[1];
      return slug && !BUILT_IN.has(slug) ? [[slug, { slug, label: item.label }] as const] : [];
    }),
  ).values(),
];

/** Social links in CMS list order, also used by other content pages. */
export const socials: Social[] = siteData.socials.map((social) => ({
  ...social,
  icon: assetUrl(social.icon),
  // The CMS saves an emptied order field as null.
  footerOrder: social.footerOrder ?? undefined,
  socialsPageOrder: social.socialsPageOrder ?? undefined,
}));

function socialsFor(
  visibility: 'showInFooter' | 'showOnSocialsPage',
  orderField: 'footerOrder' | 'socialsPageOrder',
): Social[] {
  return socials
    .map((social, index) => ({ social, order: social[orderField] ?? index + 1, index }))
    .filter(({ social }) => social[visibility] !== false)
    .sort((a, b) => a.order - b.order || a.index - b.index)
    .map(({ social }) => social);
}

export const footerSocials = socialsFor('showInFooter', 'footerOrder');
export const socialsPageLinks = socialsFor('showOnSocialsPage', 'socialsPageOrder');

/** Home page content — content/home.json ("Home" under Content pages in the CMS). */
export const home = {
  title: (homeData as { title?: string | null }).title?.trim(),
  datesLabel: (homeData as { datesLabel?: string | null }).datesLabel?.trim(),
  festivalDate: homeData.festivalDate,
  intro: homeData.intro,
  showCountdown: homeData.showCountdown,
  countdownCaption: (homeData as { countdownCaption?: string | null }).countdownCaption,
  showAftermovie: homeData.showAftermovie,
  aftermovie: homeData.aftermovie,
};
