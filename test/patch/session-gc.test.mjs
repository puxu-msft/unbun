import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'

import { sessionGcFeature } from '../../lib/patch/targets/claude/session-gc.mjs'
import { ABSENT, CLEAN, MIXED, PATCHED, UNSUPPORTED } from '../../lib/patch/targets/claude/variants.mjs'
import { openFileReader } from '../../lib/patch/io/raw-reader.mjs'
import { normalizeSubstates } from '../../lib/patch/targets/claude/probe.mjs'

const LIVE_BINARY = process.env.UNBUN_CC_LIVE_BINARY || '/home/xp/.local/share/claude/versions/2.1.220'

// 逐字复刻真机 2.1.220 的 minified 形态。每段前后都留了填充，使锚点不落在 buffer 边界上——
// 边界命中是另一类失效，由 `windowed detection` 那组用例单独覆盖。
const CUTOFF_CLEAN = 'function RG(e){let r=(us()||{}).cleanupPeriodDays??etf;if(r===0)return null;if(e!==void 0&&e<r)r=e;let n=r*24*60*60*1000;return new Date(Date.now()-n)}'
const CUTOFF_PATCHED = CUTOFF_CLEAN.replace('if(r===0)', 'if(r||!0)')
const IMAGE_CLEAN = 'for(let o of n){if(o.name===r)continue;let i=V_n.join(t,o.name);try{await e.rm(i,{recursive:!0,force:!0}),w(`Cleaned up old image cache: ${i}`)}catch{}}'
const IMAGE_PATCHED = IMAGE_CLEAN.replace('{recursive:!0,force:!0}),w(`Cleaned up', '{recursive:!1,force:!0}),w(`Cleaned up')
const DRAFT_CLEAN = 'let{q:n,collapsed:o,ts:i}=r.data;if(Date.now()-i>qef)return;return{q:n,collapsed:o??[]}}async function bYo(){return Vc("job_sweep_drafts",async()=>{let e;try{e=await Ibt.readdir(BN())}catch{return}let t=Date.now();await Promise.all(e.filter((r)=>r.startsWith(".draft-")).map(async(r)=>{}))})}'
const DRAFT_PATCHED = DRAFT_CLEAN
  .replace('if(Date.now()-i>qef)', 'if((-1/0)/**/-i>qef)')
  .replace('.startsWith(".draft-")', '.startsWith("/draft-")')

const FILLER = 'x'.repeat(64)

function corpus({ cutoff = CUTOFF_CLEAN, image = IMAGE_CLEAN, draft = DRAFT_CLEAN } = {}) {
  return Buffer.from(
    [FILLER, image, FILLER, cutoff, FILLER, draft, FILLER].filter(Boolean).join(''),
    'latin1',
  )
}

// 防空跑（`a-pass-on-an-input-lacking-the-structure-is-a-vacuous-pass`）：每条正样本都必须机械
// 导出「被检结构在本样本里出现了几次」。为 0 的用例不是通过，是未验证。
function structureCounts(bytes) {
  const text = bytes.toString('latin1')
  const count = (needle) => text.split(needle).length - 1
  return {
    'cutoff-anchor': count('cleanupPeriodDays??'),
    'image-anchor': count('Cleaned up old image cache: ${'),
    'draft-anchor': count('Vc("job_sweep_drafts"'),
  }
}

function kindsOf(substates) {
  return substates.map((site) => site.id)
}

describe('session-gc fixture integrity', () => {
  test('the all-clean corpus actually contains every structure under test', () => {
    // 这条不是形式主义：若哪天 fixture 被改坏、锚点消失，下面所有「clean」断言都会因为
    // 「压根没东西可查」而通过。先把计数钉死。
    expect(structureCounts(corpus())).toEqual({
      'cutoff-anchor': 1,
      'image-anchor': 1,
      'draft-anchor': 1,
    })
  })

  test('clean and patched replacements are byte-for-byte equal length', () => {
    expect(CUTOFF_PATCHED.length).toBe(CUTOFF_CLEAN.length)
    expect(IMAGE_PATCHED.length).toBe(IMAGE_CLEAN.length)
    expect(DRAFT_PATCHED.length).toBe(DRAFT_CLEAN.length)
    // 而且必须真的改动了——等长的另一种满足方式是什么都没换。
    expect(CUTOFF_PATCHED).not.toBe(CUTOFF_CLEAN)
    expect(IMAGE_PATCHED).not.toBe(IMAGE_CLEAN)
    expect(DRAFT_PATCHED).not.toBe(DRAFT_CLEAN)
  })
})

describe('session-gc detection', () => {
  test('reports every one of the four sites clean', () => {
    const bytes = corpus()
    expect(sessionGcFeature.detect(bytes)).toMatchObject({ state: CLEAN, sites: 4 })
    expect(kindsOf(sessionGcFeature.observe_substates(bytes))).toEqual([
      'session-gc:cutoff:0',
      'session-gc:image-cache:0',
      'session-gc:draft-sweep:0',
      'session-gc:draft-ttl:0',
    ])
  })

  test('reports every one of the four sites patched', () => {
    const bytes = corpus({ cutoff: CUTOFF_PATCHED, image: IMAGE_PATCHED, draft: DRAFT_PATCHED })
    expect(sessionGcFeature.detect(bytes)).toMatchObject({ state: PATCHED, sites: 4 })
  })

  test('a partially patched binary is mixed, not silently clean', () => {
    const bytes = corpus({ cutoff: CUTOFF_PATCHED })
    expect(sessionGcFeature.detect(bytes).state).toBe(MIXED)
  })

  test('the two draft sites are independent so half a draft patch stays mixed', () => {
    // 只补 bYo 不解除 Xef 的 24h 限制，用户可观察行为不变——这一半必须看得见。
    const halfDraft = DRAFT_CLEAN.replace('.startsWith(".draft-")', '.startsWith("/draft-")')
    const bytes = corpus({ draft: halfDraft })
    const substates = sessionGcFeature.observe_substates(bytes)
    const byId = Object.fromEntries(substates.map((site) => [site.id, site.state]))
    expect(byId['session-gc:draft-sweep:0']).toBe(PATCHED)
    expect(byId['session-gc:draft-ttl:0']).toBe(CLEAN)
    expect(sessionGcFeature.detect(bytes).state).toBe(MIXED)
  })
})

describe('session-gc fail-closed behaviour', () => {
  test('a missing essential cutoff anchor makes the whole feature unsupported', () => {
    const bytes = corpus({ cutoff: '' })
    expect(structureCounts(bytes)['cutoff-anchor']).toBe(0)
    expect(sessionGcFeature.detect(bytes).state).toBe(UNSUPPORTED)
  })

  test('a missing best-effort anchor becomes an absent placeholder, not unsupported', () => {
    const bytes = corpus({ image: '' })
    expect(structureCounts(bytes)['image-anchor']).toBe(0)
    const substates = sessionGcFeature.observe_substates(bytes)
    const absent = substates.find((site) => site.id === 'session-gc:image-cache:absent')
    expect(absent).toMatchObject({ state: ABSENT, length: 0 })
    expect(sessionGcFeature.detect(bytes)).toMatchObject({ state: CLEAN, sites: 3, optional: true })
  })

  for (const [label, mutate] of [
    ['the guard keyword changed', (text) => text.replace(')return null;', ')return xxxx;')],
    ['the core is neither clean nor patched', (text) => text.replace('if(r===0)', 'if(r==!1)')],
    ['the default identifier is gone', (text) => text.replace('cleanupPeriodDays??etf', 'cleanupPeriodDays??42')],
  ]) {
    test(`refuses to guess when ${label}`, () => {
      const bytes = corpus({ cutoff: mutate(CUTOFF_CLEAN) })
      // 锚点仍在——正控，证明这条用例真的走到了文法解析而不是「锚点没找到」。
      expect(structureCounts(bytes)['cutoff-anchor']).toBe(1)
      expect(sessionGcFeature.detect(bytes)).toMatchObject({
        state: UNSUPPORTED,
        code: 'session_gc_variant_unsupported',
      })
      expect(() => sessionGcFeature.apply(bytes)).toThrow(/session_gc_variant_unsupported/)
    })
  }
})

describe('session-gc round trip', () => {
  test('apply then reverse restores the original bytes exactly', () => {
    const original = corpus()
    const applied = sessionGcFeature.apply(original)
    expect(applied.edits).toBe(4)
    expect(applied.bytes.length).toBe(original.length)
    expect(applied.bytes.equals(original)).toBe(false)
    expect(sessionGcFeature.detect(applied.bytes).state).toBe(PATCHED)

    const reversed = sessionGcFeature.reverse(applied.bytes)
    expect(reversed.edits).toBe(4)
    // 精确逆向：四个替换区间都不含 minified 标识符，所以这里必须是逐字节相等而不是「状态相同」。
    expect(reversed.bytes.equals(original)).toBe(true)
  })

  test('apply produces exactly the audited patched bytes', () => {
    const applied = sessionGcFeature.apply(corpus())
    expect(applied.bytes.equals(corpus({
      cutoff: CUTOFF_PATCHED,
      image: IMAGE_PATCHED,
      draft: DRAFT_PATCHED,
    }))).toBe(true)
  })

  test('applying twice is a no-op', () => {
    const once = sessionGcFeature.apply(corpus())
    const twice = sessionGcFeature.apply(once.bytes)
    expect(twice.edits).toBe(0)
    expect(twice.bytes.equals(once.bytes)).toBe(true)
  })

  test('replay reproduces whatever it observed, absent placeholders included', () => {
    const bytes = corpus({ image: '' })
    const observed = sessionGcFeature.observe_substates(bytes)
    const replayed = sessionGcFeature.replay_substates(bytes, observed)
    expect(replayed.edits).toBe(0)
    expect(replayed.bytes.equals(bytes)).toBe(true)
  })
})

describe('session-gc windowed detection', () => {
  const liveAvailable = existsSync(LIVE_BINARY)

  test.skipIf(!liveAvailable)('windowed detection equals full detection on the live binary', () => {
    const reader = openFileReader(LIVE_BINARY)
    try {
      const ranges = sessionGcFeature.probe_windows(reader)
      expect(ranges.length).toBeGreaterThan(0)
      // 正控：候选窗必须真的比整个文件小，否则「窗口化」是空话。
      const covered = ranges.reduce((sum, [start, end]) => sum + (end - start), 0)
      expect(covered).toBeLessThan(reader.size / 10)

      const windows = ranges.map(([start, end]) => ({ offset: start, bytes: reader.slice(start, end - start) }))
      const windowed = sessionGcFeature.detect_windows(windows)
      const windowedSubstates = normalizeSubstates(sessionGcFeature, windows, reader.size)

      const full = reader.slice(0, reader.size)
      const fullDetected = sessionGcFeature.detect(full)
      const fullSubstates = sessionGcFeature.observe_substates(full)

      // 不变量：windowed 与 full 的 state / 站点数 / substate identity 必须逐项相等。
      expect(windowed.state).toBe(fullDetected.state)
      expect(windowed.sites.length).toBe(fullDetected.sites)
      expect(windowedSubstates).toEqual(fullSubstates)
      expect(kindsOf(fullSubstates)).toEqual([
        'session-gc:cutoff:0',
        'session-gc:image-cache:0',
        'session-gc:draft-sweep:0',
        'session-gc:draft-ttl:0',
      ])
    } finally {
      reader.close()
    }
  }, 120_000)

  test('windowed detection on a synthetic corpus matches full detection', () => {
    const bytes = corpus()
    const full = sessionGcFeature.observe_substates(bytes)
    // 刻意把每个站点切进不同的窗，模拟真机上 image-cache 距其余三个约 1.7MB 的布局。
    const split = Math.floor(bytes.length / 2)
    const windows = [
      { offset: 0, bytes: bytes.subarray(0, split) },
      { offset: split, bytes: bytes.subarray(split) },
    ]
    // 鉴别力正控：这条用例只有在站点**真的**分散到两个窗里时才在测跨窗聚合。任一窗为空、
    // 或某个窗独占全部四个站点，它就退化成一次普通的 full detect。
    const perWindow = windows.map((window) => sessionGcFeature.observe_raw_sites(window.bytes).length)
    expect(perWindow.every((count) => count > 0)).toBe(true)
    expect(Math.max(...perWindow)).toBeLessThan(4)

    expect(normalizeSubstates(sessionGcFeature, windows, bytes.length)).toEqual(full)
  })
})
