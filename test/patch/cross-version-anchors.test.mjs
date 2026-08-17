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

// 聚合的 `sites > 0` 挡不住「某一类站点静默消失」：channels 从 4 类掉到 3 类时它依然大于 0，state 也还是 clean。cap-strip 正是这样在 2.1.222 起的每个 build 上失配却无人发现——它是 optional 站点，缺失既不改 state 也不改 sites>0，而 apply() 会跳过它，于是补丁少打一处却报成功。所以这里按**站点种类**做补集断言。
// 只断言最新已装 build：老 build 缺一个后来才出现的站点是合法的，而「最新 build 缺一个已声明站点」只有两种解释——文法漂移，或上游删了这条路径。两种都必须由人重新取证，不能静默放过。
function newestVersion() {
  return versions.length === 0 ? null : versions[versions.length - 1]
}

describe('cross-version anchor stability', () => {
  const newest = newestVersion()

  test.skipIf(newest === null)('every declared site kind is observed on the newest installed build', () => {
    const probe = probeClaudeBinary(newest)
    const missing = []
    const observedCensus = {}
    for (const feature of claudeFeatureRegistry.features()) {
      const observed = new Set(
        (probe.features[feature.name].substates ?? [])
          .filter((substate) => substate.state !== 'absent')
          .map((substate) => String(substate.id).split(':')[1]),
      )
      observedCensus[feature.name] = [...observed]
      for (const site of feature.sites ?? []) {
        if (!observed.has(site.kind)) missing.push(`${feature.name}:${site.kind}`)
      }
    }
    // 鉴别力正控：先证明这份普查真的看到了站点，否则「没有缺失」可能只是整体为空。
    expect(Object.values(observedCensus).flat().length).toBeGreaterThan(0)
    expect(missing, `${path.basename(newest)} ${JSON.stringify(observedCensus, null, 2)}`).toEqual([])
  }, 300_000)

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
