import { CLAUDE_FEATURE_NAMES } from '../../lib/patch/targets/claude/index.mjs'

export function statesWith(overrides = {}) {
  return Object.assign(Object.fromEntries(CLAUDE_FEATURE_NAMES.map((name) => [name, 'clean'])), overrides)
}
