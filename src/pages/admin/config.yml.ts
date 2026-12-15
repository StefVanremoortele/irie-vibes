import type { APIRoute } from 'astro';
import { execFileSync } from 'node:child_process';
import source from '../../cms/config.yml?raw';
import { menuPages } from '../../data/site';

// The Sveltia CMS config (src/cms/config.yml), with backend.branch set to the
// branch this site is built from: the production build (main) commits CMS saves
// to main, the concept build (dev) to dev, so test edits don't go live.
// CMS_BRANCH overrides it; outside a git checkout it stays main.
function buildBranch(): string {
  if (process.env.CMS_BRANCH) return process.env.CMS_BRANCH;
  try {
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim();
    return branch && branch !== 'HEAD' ? branch : 'main';
  } catch {
    return 'main';
  }
}

// The GitHub repository CMS saves go to: the one this checkout was cloned from
// (remote origin), so a copy of the site in another repository edits that
// repository and not this one. CMS_REPO (owner/name) overrides it; without a
// GitHub origin it stays as written in config.yml.
function buildRepo(): string | null {
  if (process.env.CMS_REPO) return process.env.CMS_REPO;
  try {
    const url = execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const match = url.match(/^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@[^:]+:|ssh:\/\/git@[^/]+\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

// Content pages entries for pages made from menu links (e.g. /socials → content/pages/socials.json),
// in menu order, added at the @menu-pages marker. The file may not exist yet: the CMS creates it on save.
function menuPageEntries(): string {
  return menuPages
    .map(({ slug, label }) =>
      [
        `      - name: menu-${slug}`,
        `        label: ${JSON.stringify(label)}`,
        `        file: "content/pages/${slug}.json"`,
        `        fields: *contentPageFields`,
      ].join('\n'),
    )
    .join('\n');
}

export const GET: APIRoute = () => {
  const repo = buildRepo();
  const config = (repo ? source.replace(/^(\s+repo:)\s*\S+.*$/m, `$1 ${repo}`) : source)
    .replace(/^(\s+branch:)\s*main\b.*$/m, `$1 ${buildBranch()}`)
    .replace(/^\s*# @menu-pages\b.*$/m, menuPageEntries());
  return new Response(config, { headers: { 'Content-Type': 'text/yaml; charset=utf-8' } });
};
