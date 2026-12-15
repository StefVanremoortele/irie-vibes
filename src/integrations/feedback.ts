import type { AstroIntegration } from 'astro';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { feedbackEnabled } from '../../scripts/feedback-enabled.mjs';
import { handleFeedbackRequest } from '../../scripts/feedback-server.mjs';

// Feedback tool: the Shift+F / "Feedback" capture script on every page, the
// /feedback inbox (feedback, changelog and developer notes tabs; /changelog
// redirects there). The API is served by the dev server
// here and by scripts/production.mjs in production (both via
// scripts/feedback-server.mjs). Development only: a build of `main`
// (production) leaves it out entirely, also the feedback CMS in
// public/admin/feedback/; see scripts/feedback-enabled.mjs (FEEDBACK_TOOL=off
// does the same, the agent platform's worker sets it for build previews).
export default function feedbackIntegration(): AstroIntegration {
  if (!feedbackEnabled()) {
    return {
      name: 'irie-vibes-feedback',
      hooks: {
        'astro:build:done': ({ dir }) => {
          rmSync(new URL('admin/feedback/', dir), { recursive: true, force: true });
        },
      },
    };
  }
  return {
    name: 'irie-vibes-feedback',
    hooks: {
      'astro:config:setup': ({ injectRoute, injectScript }) => {
        injectRoute({ pattern: '/feedback', entrypoint: new URL('../feedback/feedback.astro', import.meta.url).pathname });
        injectRoute({ pattern: '/changelog', entrypoint: new URL('../feedback/changelog.astro', import.meta.url).pathname });
        injectScript('page', `import '/src/feedback/inline-feedback.ts';`);
      },
      'astro:server:setup': ({ server }) => {
        server.middlewares.use((req, res, next) => {
          handleFeedbackRequest(req, res).then((handled) => {
            if (!handled) next();
          }, next);
        });
      },
    },
  };
}
