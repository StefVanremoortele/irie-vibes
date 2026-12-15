import { execFileSync } from 'node:child_process';

// The feedback tool (capture script, /feedback, /changelog, /admin/feedback/ and
// the /__feedback/ API) lives only on development: off in a checkout of `main`
// (production), on in any other branch. FEEDBACK_TOOL=off or =on overrides it;
// outside a git checkout it is off (the agent platform's build previews set
// FEEDBACK_TOOL=off anyway).
export function feedbackEnabled(cwd = process.cwd()) {
  if (process.env.FEEDBACK_TOOL === 'off') return false;
  if (process.env.FEEDBACK_TOOL === 'on') return true;
  try {
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return Boolean(branch) && branch !== 'main' && branch !== 'HEAD';
  } catch {
    return false;
  }
}
