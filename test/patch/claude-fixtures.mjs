import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

import { CLAUDE_FEATURE_NAMES, cleanStates } from '../../lib/patch/targets/claude/index.mjs'

export const CLAUDE_V2_CLEAN_URL = new URL('../../contract/golden/claude-v2/synthetic-clean.bin', import.meta.url)

// 已安装的真机版本清单。放在共享 helper 里而不是各文件各写一份：多份副本会漂，而漂了没人发现。
//
// 覆盖**全部**已安装版本，不是某一条写死的绝对路径。曾经有一条 windowed/full 平价用例写作
// `skipIf(!existsSync('/home/xp/.local/share/claude/versions/2.1.220'))`——一台机器、一个版本、
// 一条绝对路径。合并态复核（MSR2-02）用 mutation 证实：在任何没有那条路径的机器上，JS 的
// 窗口化探测对 session-gc / draft-retention 可以整体失效而全套零失败。
const VERSIONS_ROOT = process.env.UNBUN_CC_VERSIONS_ROOT || '/home/xp/.local/share/claude/versions'
export const VERSIONS_ROOT_LABEL = VERSIONS_ROOT

export function installedBinaries() {
  if (!existsSync(VERSIONS_ROOT)) return []
  return readdirSync(VERSIONS_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^\d+(?:\.\d+)+$/.test(entry.name))
    .map((entry) => path.join(VERSIONS_ROOT, entry.name))
    .sort()
}

export function featureObservations(state = 'clean') {
  return Object.fromEntries(CLAUDE_FEATURE_NAMES.map((name) => [name, { state }]))
}

export { CLAUDE_FEATURE_NAMES, cleanStates }
