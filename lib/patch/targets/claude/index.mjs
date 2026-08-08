import { FeatureRegistry } from '../../core/registry.mjs'
import { agentModelFeature } from './agent-model.mjs'
import { channelsFeature } from './channels.mjs'
import { draftRetentionFeature } from './draft-retention.mjs'
import { sessionGcFeature } from './session-gc.mjs'
import { sourceExecFeature } from './source-exec.mjs'
import { worktreeAdmissionFeature } from './worktree-admission.mjs'

export { agentModelFeature, channelsFeature, draftRetentionFeature, sessionGcFeature, sourceExecFeature, worktreeAdmissionFeature }

export const claudeFeatureRegistry = new FeatureRegistry([
  sourceExecFeature,
  agentModelFeature,
  channelsFeature,
  sessionGcFeature,
  draftRetentionFeature,
  worktreeAdmissionFeature,
])

// 单一真相源：store manifest、transaction、snapshot 与 probe 都从这里取 feature 名，
// 不再各自硬编码字面量数组——每加一个 feature 就要同步四处字面量是「下一个 feature 还会
// 再踩一次」的坑，本轮一并消除。
export const CLAUDE_FEATURE_NAMES = Object.freeze(claudeFeatureRegistry.features().map((feature) => feature.name))

export function cleanStates() {
  return Object.fromEntries(CLAUDE_FEATURE_NAMES.map((name) => [name, 'clean']))
}