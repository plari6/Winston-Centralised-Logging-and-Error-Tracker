// AI layer wiring: the multi-model fallback router (src/ai) or null when no provider key is set.
// Everything that uses AI here has a rules fallback, so null simply means "rules only".
import { createRouterFromEnv } from './ai/index.js';

export function createAi(env = process.env, { log = () => {}, simulate = [], providers } = {}) {
  if (env.AI_DISABLED === '1') return null;
  const ai = createRouterFromEnv(env, {
    simulate,
    providers,
    onEvent: (e) => { if (e.type === 'failure') log('warn', `[ai] ${e.target} ${e.kind} -> next model`); },
  });
  return ai.status().some((t) => t.state !== 'disabled') ? ai : null;
}
