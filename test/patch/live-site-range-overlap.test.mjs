import { describe, expect, test } from 'bun:test'
import path from 'node:path'

import { openFileReader } from '../../lib/patch/io/raw-reader.mjs'
import { claudeFeatureRegistry } from '../../lib/patch/targets/claude/index.mjs'
import { normalizeSubstates } from '../../lib/patch/targets/claude/probe.mjs'
import { ABSENT, UNSUPPORTED } from '../../lib/patch/targets/claude/variants.mjs'
import { VERSIONS_ROOT_LABEL, installedBinaries } from './claude-fixtures.mjs'

function featureObservation(reader, feature) {
  const probeRanges = feature.probe_windows(reader) ?? []
  const windows = probeRanges.map(([start, end]) => ({
    offset: start,
    bytes: reader.slice(start, end - start),
  }))
  const detected = feature.detect_windows(windows)
  const substates = normalizeSubstates(feature, windows, reader.size)
  return {
    state: detected.state,
    ranges: substates
      .filter((site) => site.state !== ABSENT && site.state !== UNSUPPORTED && site.length > 0)
      .map((site) => ({
        feature: feature.name,
        id: site.id,
        start: site.offset,
        end: site.offset + site.length,
      })),
  }
}

// 排除某个版本时**必须记下排除原因**，不能只返回 null。
//
// MSR2-03：原来任一 feature 报 unsupported 就整体 `return null`，全部版本被排除时走一条写着
// 「本机没有同时支持全部 feature 的二进制」的 skip。那条理由把原因归给**机器库存**，而它同样
// 会被**实现回归**满足——复核者实测两次：把 image parser 焊死为 `$z9`、或把 probeWindows 塌缩
// 成最后一个窗，本文件都从 `1 pass / 227 assertions` 退化成 `0 pass / 1 skip / 0 fail`。
//
// 也就是说这个 oracle 会在**最需要它的时候**（实现刚被改坏时）自己退出，且退出得像是环境问题。
function inspectBinary(binary) {
  const reader = openFileReader(binary)
  try {
    const ranges = []
    const unsupportedFeatures = []
    for (const feature of claudeFeatureRegistry.features()) {
      const observed = featureObservation(reader, feature)
      if (observed.state === UNSUPPORTED || observed.ranges.length === 0) {
        unsupportedFeatures.push(feature.name)
        continue
      }
      ranges.push(...observed.ranges)
    }
    return { unsupportedFeatures, ranges: unsupportedFeatures.length === 0 ? ranges : null }
  } finally {
    reader.close()
  }
}

const binaries = installedBinaries()
const inventory = binaries.map((binary) => ({ binary, ...inspectBinary(binary) }))
const supported = inventory.filter((entry) => entry.ranges != null)
const excluded = inventory
  .filter((entry) => entry.ranges == null)
  .map((entry) => `${path.basename(entry.binary)}(${entry.unsupportedFeatures.join('+')})`)
// 全部 feature 都判不出来的版本不是「老版本合法地不支持新 feature」——那是 parser 坏了。
// 这一支必须失败而不是跳过；而「部分 feature 不支持」仍按正常版本演进放行。
const totallyUnreadable = inventory
  .filter((entry) => entry.unsupportedFeatures.length === claudeFeatureRegistry.names().length)
  .map((entry) => path.basename(entry.binary))

describe('live Claude feature site ownership', () => {
  if (binaries.length === 0) {
    test.skip(`no installed Claude Code binary under ${VERSIONS_ROOT_LABEL} for writable-range overlap checks`, () => {})
  } else if (totallyUnreadable.length > 0) {
    test('every installed binary is readable by at least one registered feature', () => {
      expect(totallyUnreadable, `these installed binaries report every feature unsupported, which is a parser regression rather than version skew: ${totallyUnreadable.join(', ')}`).toEqual([])
    })
  } else if (supported.length === 0) {
    test('at least one installed binary supports every registered feature', () => {
      // 不再静默跳过。到这里说明每个版本都**部分**可读却无一完整——可能是合法的版本演进，也可能
      // 是回归；无法自证，因此把排除清单顶到断言消息里，让读输出的人能分辨，而不是看到一句
      // 「本机没有合适的二进制」就以为是环境问题。
      expect(supported.length, `no installed binary supports every registered feature; excluded: ${excluded.join(', ')}`).toBeGreaterThan(0)
    })
  } else {
    test('writable ranges from different features never overlap', () => {
      expect(supported.length + excluded.length).toBe(binaries.length)
      expect(supported.length, `excluded installed versions: ${excluded.join(', ') || 'none'}`).toBeGreaterThan(0)
      for (const { binary, ranges } of supported) {
        const represented = new Set(ranges.map((range) => range.feature))
        expect(represented, path.basename(binary)).toEqual(new Set(claudeFeatureRegistry.names()))
        expect(ranges.length, path.basename(binary)).toBeGreaterThanOrEqual(represented.size)

        for (let index = 0; index < ranges.length; index++) {
          for (const right of ranges.slice(index + 1)) {
            const left = ranges[index]
            if (left.feature === right.feature) continue
            expect(
              left.end <= right.start || right.end <= left.start,
              `${path.basename(binary)}: ${left.id} [${left.start}, ${left.end}) overlaps ${right.id} [${right.start}, ${right.end})`,
            ).toBe(true)
          }
        }
      }
    }, 300_000)
  }
})
