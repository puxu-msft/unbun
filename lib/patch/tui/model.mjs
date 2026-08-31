import { closeFeatures } from '../core/dependencies.mjs'
import { claudeFeatureRegistry } from '../targets/claude/index.mjs'

function closeTargets(features) {
  return closeFeatures(claudeFeatureRegistry, features)
}

function targetRows(group) {
  return group.rows.filter((row) => row.selectable && row.target).map((row) => row.feature)
}

function currentTargets(group) {
  return group.rows.filter((row) => row.selectable && row.state === 'patched').map((row) => row.feature)
}

function sameFeatures(left, right) {
  return left.length === right.length && left.every((feature, index) => feature === right[index])
}

export function createTuiState(binaries) {
  if (!Array.isArray(binaries)) throw new TypeError('loadRows must return an array')
  return {
    groups: binaries.map((binary, groupIndex) => ({
      path: binary.path,
      version: binary.version,
      hasBaseline: binary.hasBaseline === true,
      entryDigest: binary.entryDigest,
      rows: claudeFeatureRegistry.topologicalNames().map((feature) => {
        const status = binary.features?.[feature] ?? { state: 'unsupported', details: ['missing_feature_status'] }
        return {
          id: `${groupIndex}:${feature}`,
          path: binary.path,
          version: binary.version,
          feature,
          state: status.state,
          details: status.details ?? [],
          selectable: status.state !== 'unsupported',
          target: status.state === 'patched' || status.state === 'mixed',
        }
      }),
    })),
  }
}

export function visibleRows(state, filter = '') {
  const tokens = filter.trim().toLowerCase().split(/\s+/).filter(Boolean)
  return state.groups.flatMap((group) => group.rows).filter((row) => {
    const haystack = `${row.path} ${row.version} ${row.feature} ${row.state}`.toLowerCase()
    return tokens.every((token) => haystack.includes(token))
  })
}

export function toggleRow(state, rowId) {
  const selected = state.groups.flatMap((group) => group.rows).find((row) => row.id === rowId)
  if (!selected?.selectable) return state
  return {
    groups: state.groups.map((group) => ({
      ...group,
      rows: group.rows.map((row) => row.id === rowId ? { ...row, target: !row.target } : row),
    })),
  }
}

export function toggleAllVisible(state, filter = '') {
  const actionable = visibleRows(state, filter).filter((row) => row.selectable)
  if (actionable.length === 0) return state
  const ids = new Set(actionable.map((row) => row.id))
  const target = actionable.some((row) => !row.target)
  return {
    groups: state.groups.map((group) => ({
      ...group,
      rows: group.rows.map((row) => ids.has(row.id) ? { ...row, target } : row),
    })),
  }
}

export function planTargets(state) {
  const plans = []
  for (const group of state.groups) {
    const targetFeatures = closeTargets(targetRows(group))
    const currentFeatures = closeTargets(currentTargets(group))
    const mixed = group.rows.some((row) => row.selectable && row.state === 'mixed')
    if (sameFeatures(targetFeatures, currentFeatures) && !mixed) continue
    const selectedMixed = group.rows.some((row) => row.state === 'mixed' && row.target)
    plans.push({
      binary: group.path,
      targetFeatures,
      entryDigest: group.entryDigest,
      kind: mixed ? selectedMixed ? 'replay-mixed' : 'revert-mixed' : targetFeatures.length === 0 ? 'revert-all' : 'patch',
    })
  }
  return plans
}

export function planLabel(plan) {
  if (plan.kind === 'replay-mixed') return `replay mixed -> [${plan.targetFeatures.join(',')}]`
  if (plan.kind === 'revert-mixed') return `revert mixed -> [${plan.targetFeatures.join(',')}]`
  if (plan.kind === 'revert-all') return 'revert all'
  return `patch[${plan.targetFeatures.join(',')}]`
}

// 以下是呈现层。它与 Python/Textual 侧刻意保持同构（用户 2026-08-31 裁决：两套 TUI 的呈现层同步，往好的方向对齐），因为 TUI 的 `enter` 直接写盘、没有二次确认模态——「按下之前能否一眼看清这次会对每台二进制做什么」因此是安全属性而不是体验偏好。
//
// 判据放在 model 层而不是组件里，是为了让它不需要终端就能被断言；组件只负责把它变成 Ink 元素。

// feature 名列宽 = 最长 feature 名，用于状态列纵向对齐（否则短名如 channels 会让徽章左移，一列状态读起来像散的）。
export const FEATURE_COLUMN_WIDTH = Math.max(...claudeFeatureRegistry.names().map((name) => name.length))

// 状态 -> (徽章英文词, 语义色)。英文词本身即无色终端下的双通道回退：不依赖颜色也能读懂。
export const STATUS_DISPLAY = Object.freeze({
  clean: { word: 'CLEAN', color: 'green' },
  patched: { word: 'PATCHED', color: 'yellow' },
  mixed: { word: 'MIXED', color: 'yellow' },
  unsupported: { word: 'UNSUPPORTED', color: 'red' },
})

export const STATUS_ORDER = Object.freeze(['clean', 'patched', 'mixed', 'unsupported'])

export function statusDisplay(state) {
  return STATUS_DISPLAY[state] ?? { word: String(state).toUpperCase(), color: 'red' }
}

export function badgeText(state) {
  return ` ${statusDisplay(state).word} `
}

export function featureColumn(feature) {
  return feature.padEnd(FEATURE_COLUMN_WIDTH)
}

// 一个 feature 自己是 patched、但它依赖的某个 feature 不是——补丁在字节上打上了，运行时却不生效。这是用户在提交前最需要看见的一种状态，而它无法从单行的 state 读出来。
export function unmetDependencies(group, row) {
  if (row.state !== 'patched') return []
  const states = new Map(group.rows.map((candidate) => [candidate.feature, candidate.state]))
  return claudeFeatureRegistry.get(row.feature).requires.filter((dependency) => states.get(dependency) !== 'patched')
}