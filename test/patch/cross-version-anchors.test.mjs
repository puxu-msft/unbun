import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

import { claudeFeatureRegistry } from '../../lib/patch/targets/claude/index.mjs'
import { probeClaudeBinary } from '../../lib/patch/targets/claude/probe.mjs'

// 单版本校准的单测**抓不到**「锚点里混进了 minified 局部名」这类缺陷：语料是照着那一个版本
// 抄的，自然处处匹配。真实发生过两次——
//
//   * `image-cache` 把日志函数名固化进文法（2.1.214 是 `T(`，2.1.217/2.1.220 是 `w(`）；
//   * `draft-retention` 的锚点写成 `Vc("job_sweep_drafts"`，而 `Vc` 是包装函数的局部名。
//
// 两处都让「机制明明存在」的旧版本被判成 unsupported，而 27 项单测全绿。唯一逼出它的手段是
// 拿多个真实版本跑同一套探测。本文件把这条手段固化成回归。
const VERSIONS_ROOT = '/home/xp/.local/share/claude/versions'

function installedVersions() {
  if (!existsSync(VERSIONS_ROOT)) return []
  return readdirSync(VERSIONS_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^\d+(?:\.\d+)+$/.test(entry.name))
    .map((entry) => path.join(VERSIONS_ROOT, entry.name))
    .sort()
}

const versions = installedVersions()

describe('cross-version anchor stability', () => {
  test.skipIf(versions.length < 2)('no audited feature degrades to unsupported on any installed version', () => {
    // 鉴别力正控：样本必须真的有多个版本，否则这条退化成一次普通的单版本探测。
    expect(versions.length).toBeGreaterThanOrEqual(2)

    const observed = {}
    for (const binary of versions) {
      const probe = probeClaudeBinary(binary)
      observed[path.basename(binary)] = Object.fromEntries(
        Object.entries(probe.features).map(([name, status]) => [name, status.state]),
      )
    }

    const unsupported = []
    for (const [version, states] of Object.entries(observed)) {
      for (const [name, state] of Object.entries(states)) {
        if (state === 'unsupported') unsupported.push(`${version}/${name}`)
      }
    }
    // 失败时把整张表打出来——只报「有 unsupported」会让人再手工跑一遍才知道是哪个。
    expect(unsupported, JSON.stringify(observed, null, 2)).toEqual([])

    // 每个 feature 在每个版本上都必须观测到站点，否则「不是 unsupported」可能只是空集合。
    for (const feature of claudeFeatureRegistry.features()) {
      for (const binary of versions) {
        const probe = probeClaudeBinary(binary)
        expect(probe.features[feature.name].sites, `${path.basename(binary)}/${feature.name}`)
          .toBeGreaterThan(0)
      }
    }
  }, 300_000)
})
