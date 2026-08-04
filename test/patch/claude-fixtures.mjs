import { CLAUDE_FEATURE_NAMES, cleanStates } from '../../lib/patch/targets/claude/index.mjs'

export const CLAUDE_V2_CLEAN_URL = new URL('../../contract/golden/claude-v2/synthetic-clean.bin', import.meta.url)

export function featureObservations(state = 'clean') {
  return Object.fromEntries(CLAUDE_FEATURE_NAMES.map((name) => [name, { state }]))
}

export { CLAUDE_FEATURE_NAMES, cleanStates }
