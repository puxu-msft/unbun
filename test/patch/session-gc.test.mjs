import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'

import { __testing as draftTesting, draftRetentionFeature } from '../../lib/patch/targets/claude/draft-retention.mjs'
import { __testing as sessionTesting, sessionGcFeature } from '../../lib/patch/targets/claude/session-gc.mjs'
import { ABSENT, CLEAN, MIXED, PATCHED, UNSUPPORTED } from '../../lib/patch/targets/claude/variants.mjs'
import { openFileReader } from '../../lib/patch/io/raw-reader.mjs'
import { normalizeSubstates } from '../../lib/patch/targets/claude/probe.mjs'

const LIVE_BINARY = process.env.UNBUN_CC_LIVE_BINARY || '/home/xp/.local/share/claude/versions/2.1.220'

// 逐字复刻真机 2.1.220 的 minified 形态。每段前后都留了填充，使锚点不落在 buffer 边界上。
const CUTOFF_CLEAN = 'function RG(e){let r=(us()||{}).cleanupPeriodDays??etf;if(r===0)return null;if(e!==void 0&&e<r)r=e;let n=r*24*60*60*1000;return new Date(Date.now()-n)}'
const CUTOFF_PATCHED = CUTOFF_CLEAN.replace('if(r===0)', 'if(r||!0)')
const IMAGE_CLEAN = 'for(let o of n){if(o.name===r)continue;let i=V_n.join(t,o.name);try{await e.rm(i,{recursive:!0,force:!0}),qq7(`Cleaned up old image cache: ${i}`)}catch{}}'
const IMAGE_PATCHED = IMAGE_CLEAN.replace('{recursive:!0,force:!0}),qq7(`Cleaned', '{recursive:!1,force:!0}),qq7(`Cleaned')
const DRAFT_CLEAN = 'let{q:n,collapsed:o,ts:i}=r.data;if(Date.now()-i>qef)return;return{q:n,collapsed:o??[]}}async function bYo(){return Vc("job_sweep_drafts",async()=>{let e;try{e=await Ibt.readdir(BN())}catch{return}let t=Date.now();await Promise.all(e.filter((r)=>r.startsWith(".draft-")).map(async(r)=>{}))})}'
const DRAFT_PATCHED = DRAFT_CLEAN
  .replace('if(Date.now()-i>qef)', 'if((-1/0)/**/-i>qef)')
  .replace('.startsWith(".draft-")', '.startsWith("/draft-")')

const FILLER = 'x'.repeat(64)

function corpus({ cutoff = CUTOFF_CLEAN, image = IMAGE_CLEAN, draft = DRAFT_CLEAN } = {}) {
  return Buffer.from([FILLER, image, FILLER, cutoff, FILLER, draft, FILLER].join(''), 'latin1')
}

function draftWithoutFilterCorpus() {
  // `.filter((` 整段消失时，`indexOf` 返回 -1。若删掉 `at === -1` 守卫，后续解析会从固定偏移
  // `filter.length - 1` 继续。前缀刻意在该偏移放一段可误认的 tail，证明守卫本身而非下游检查承重。
  const falseTail = 'x'.repeat(8) + 'r)=>r.startsWith(".draft-"))'
  const anchoredGrammar = 'let{q:n,collapsed:o,ts:i}=r.data;if(Date.now()-i>qef)return;return{q:n,collapsed:o??[]}}async function bYo(){return Wrap("job_sweep_drafts",async()=>{})}'
  return Buffer.from(falseTail + FILLER + anchoredGrammar + FILLER, 'latin1')
}

// 防空跑（`a-pass-on-an-input-lacking-the-structure-is-a-vacuous-pass`）：每条正样本都必须机械
// 导出「被检结构在本样本里出现了几次」。为 0 的用例不是通过，是未验证。
//
// 锚点**从生产实现取**，不在这里另抄一份字面量。初版抄了一份，其中 draft 那个写的是
// `Vc("job_sweep_drafts"`——那是后来被删掉的旧锚点（`Vc` 是会漂的 minified 局部名）。它恰好
// 还在 fixture 文本里，于是计数为 1、照常通过，而它数的根本不是 draft-retention 现在依赖的
// 结构。防空跑的守卫自己空跑了：计数器回答的是「有没有 `Vc(...`」，待断言的却是「有没有这个
// feature 所需的结构」。两者名字很像，外延不同。
function anchorsOf(feature) {
  // 站点描述符不外露，但 observe_raw_sites 会对每个锚点命中产出一条记录——用它反推「这份语料
  // 里该 feature 认得几个站点」，天然与生产实现同源，无法再抄错。
  return (bytes) => feature.observe_raw_sites(bytes).length
}

function structureCounts(bytes) {
  return {
    'session-gc-sites': anchorsOf(sessionGcFeature)(bytes),
    'draft-retention-sites': anchorsOf(draftRetentionFeature)(bytes),
  }
}

// 两个 feature 共用一套站点机制（`site-grammar.mjs`），所以绝大多数不变量对两者同构。
const FEATURES = [
  {
    label: 'session-gc',
    feature: sessionGcFeature,
    testing: sessionTesting,
    ids: ['session-gc:cutoff:0', 'session-gc:image-cache:0'],
    code: 'session_gc_variant_unsupported',
    // 让本 feature 的两个站点分别消失的语料改写
    breakEach: [['cutoff', { cutoff: '' }], ['image-cache', { image: '' }]],
    grammarDrift: [
      ['cutoff branch head', { cutoff: CUTOFF_CLEAN.replace(';if(', ';iF(') }],
      ['cutoff tail', { cutoff: CUTOFF_CLEAN.replace(')return null;', ')return  null;') }],
      ['image-cache logger call', { image: IMAGE_CLEAN.replace('qq7(`Cleaned', 'qq7[`Cleaned') }],
      ['image-cache head', { image: IMAGE_CLEAN.replace('{recursive:!', '{recursive :!') }],
      ['image-cache tail', { image: IMAGE_CLEAN.replace(',force:!0}),', ',forcE:!0}),') }],
    ],
    patchedCorpus: () => corpus({ cutoff: CUTOFF_PATCHED, image: IMAGE_PATCHED }),
    halfPatchedCorpus: () => corpus({ cutoff: CUTOFF_PATCHED }),
    relaxedEssential: new Set(['cutoff']),
    absentKind: 'image-cache',
    absentCorpus: () => corpus({ image: '' }),
  },
  {
    label: 'draft-retention',
    feature: draftRetentionFeature,
    testing: draftTesting,
    ids: ['draft-retention:sweep:0', 'draft-retention:read-ttl:0'],
    code: 'draft_retention_variant_unsupported',
    breakEach: [['both draft sites', { draft: '' }]],
    grammarDrift: [
      ['sweep search window', { draft: DRAFT_CLEAN.replace('async()=>{let e;', `async()=>{${'x'.repeat(401)}let e;`) }],
      ['sweep arrow', { draft: DRAFT_CLEAN.replace('.filter((r)=>', '.filter((r)=x') }],
      ['sweep startsWith', { draft: DRAFT_CLEAN.replace('r.startsWith(', 'r.startsWitH(') }],
      ['sweep tail', { draft: DRAFT_CLEAN.replace('startsWith(".draft-"))', 'startsWith(".draft-") )') }],
      ['read-ttl head', { draft: DRAFT_CLEAN.replace(';if(Date.now()', ';iF(Date.now()') }],
      ['read-ttl search window', { draft: DRAFT_CLEAN.replace('}async function bYo()', `${'x'.repeat(201)}}async function bYo()`) }],
      ['read-ttl minus', { draft: DRAFT_CLEAN.replace('Date.now()-i', 'Date.now()+i') }],
      ['read-ttl comparator', { draft: DRAFT_CLEAN.replace('>qef)return;return{', '+qef)return;return{') }],
      ['read-ttl tail', { draft: DRAFT_CLEAN.replace(')return;return{', ')return ;return{') }],
    ],
    patchedCorpus: () => corpus({ draft: DRAFT_PATCHED }),
    halfPatchedCorpus: () => corpus({
      draft: DRAFT_CLEAN.replace('.startsWith(".draft-")', '.startsWith("/draft-")'),
    }),
    // draft-retention 的两个站点**共用一个锚点**，因此谁也不能独自 absent——锚点在则两者都
    // 产出记录（解析成功或 unsupported），锚点不在则两者都消失。absent 分支由 session-gc 覆盖，
    // 这条结构事实由下面的 shared-anchor 用例覆盖。
    sharedAnchor: true,
  },
]

describe('claude site fixtures', () => {
  test('the all-clean corpus actually contains every structure under test', () => {
    // 若哪天 fixture 被改坏、锚点消失，下面所有「clean」断言都会因为「压根没东西可查」而通过。
    expect(structureCounts(corpus())).toEqual({
      'session-gc-sites': 2,
      'draft-retention-sites': 2,
    })
  })

  test('image-cache grammar accepts minified logger identifiers independently of their spelling', () => {
    const identifiers = ['T', 'w', 'qq7', '$', '_x9']
    for (const identifier of identifiers) {
      const image = IMAGE_CLEAN.replace('qq7(`Cleaned up old image cache:', `${identifier}(` + '`Cleaned up old image cache:')
      const bytes = corpus({ image })
      expect(bytes.toString('latin1')).toContain(`${identifier}(` + '`Cleaned up old image cache:')
      expect(sessionGcFeature.detect(bytes)).toMatchObject({ state: CLEAN, sites: 2 })
    }
  })

  test('clean and patched replacements are equal length and actually differ', () => {
    for (const [clean, patched] of [
      [CUTOFF_CLEAN, CUTOFF_PATCHED],
      [IMAGE_CLEAN, IMAGE_PATCHED],
      [DRAFT_CLEAN, DRAFT_PATCHED],
    ]) {
      expect(patched.length).toBe(clean.length)
      // 等长的另一种满足方式是什么都没换。
      expect(patched).not.toBe(clean)
    }
  })

  test('the site factory rejects unequal or identical clean/patched spans', async () => {
    // 可逆性的地基是「定长常量且等长」。等长还有一种退化满足方式——两者相同，那时 apply 什么
    // 也不做而 detect 把两态判成同一个，feature 静默失效，所以这一条也要挡。
    const { buf, createSiteFeature } = await import('../../lib/patch/targets/claude/site-grammar.mjs')
    const site = (clean, patched) => ({
      name: 'bad',
      title: 'bad',
      description: 'bad',
      sites: [{ kind: 'x', essential: true, anchor: buf('anchor'), clean: buf(clean), patched: buf(patched), parse: () => null }],
    })
    expect(() => createSiteFeature(site('===0', '||!00'))).toThrow(/equal length/)
    expect(() => createSiteFeature(site('===0', '===0'))).toThrow(/must differ/)
  })
})

for (const spec of FEATURES) {
  describe(`${spec.label} detection`, () => {
    test('reports every site clean', () => {
      const bytes = corpus()
      expect(spec.feature.detect(bytes)).toMatchObject({ state: CLEAN, sites: spec.ids.length })
      expect(spec.feature.observe_substates(bytes).map((site) => site.id)).toEqual(spec.ids)
    })

    test('reports every site patched', () => {
      expect(spec.feature.detect(spec.patchedCorpus())).toMatchObject({
        state: PATCHED,
        sites: spec.ids.length,
      })
    })

    test('a partially patched binary is mixed, not silently clean', () => {
      expect(spec.feature.detect(spec.halfPatchedCorpus()).state).toBe(MIXED)
    })

    test('is blind to the other feature\'s sites', () => {
      // 拆成两个 feature 的意义就在这里：只打其中一个，另一个必须仍然报 clean。
      const other = FEATURES.find((candidate) => candidate !== spec)
      expect(spec.feature.detect(other.patchedCorpus()).state).toBe(CLEAN)
    })
  })

  describe(`${spec.label} fail-closed behaviour`, () => {
    for (const [label, override] of spec.breakEach) {
      test(`a missing ${label} anchor makes the feature unsupported`, () => {
        // 锚点消失只证明旧文法不存在，**不证明删除机制消失**。下个版本重命名一行日志，
        // bDp() 照删，而 feature 会报 patched——所以已审计 variant 里的站点全部 essential。
        expect(spec.feature.detect(corpus(override))).toMatchObject({ state: UNSUPPORTED, code: spec.code })
      })
    }

    for (const [label, override] of spec.grammarDrift) {
      test(`a present anchor with drifted ${label} grammar fails closed before writing`, () => {
        const bytes = corpus(override)
        // 正控：锚点仍在且 raw observer 真的产出了 unsupported 记录；不能让「删空语料」冒充文法漂移。
        const raw = spec.feature.observe_raw_sites(bytes)
        expect(raw.length).toBeGreaterThan(0)
        expect(raw.some((site) => site.state === UNSUPPORTED)).toBe(true)
        expect(spec.feature.detect(bytes)).toMatchObject({ state: UNSUPPORTED, code: spec.code })

        const before = Buffer.from(bytes)
        expect(() => spec.feature.apply(bytes)).toThrow(new RegExp(spec.code))
        expect(() => spec.feature.reverse(bytes)).toThrow(new RegExp(spec.code))
        expect(() => spec.feature.apply(bytes, { mutate: true })).toThrow(new RegExp(spec.code))
        expect(bytes.equals(before)).toBe(true)
      })
    }

    if (spec.label === 'draft-retention') {
      test('a present anchor with no sweep filter cannot fall through the missing-filter guard', () => {
        const bytes = draftWithoutFilterCorpus()
        expect(bytes.includes(Buffer.from('"job_sweep_drafts"'))).toBe(true)
        expect(bytes.includes(Buffer.from('.filter(('))).toBe(false)
        const raw = spec.feature.observe_raw_sites(bytes)
        expect(raw.some((site) => site.kind === 'sweep' && site.state === UNSUPPORTED)).toBe(true)
        expect(spec.feature.detect(bytes)).toMatchObject({ state: UNSUPPORTED, code: spec.code })
        expect(() => spec.feature.apply(bytes)).toThrow(new RegExp(spec.code))
      })
    }

    test('refuses to write a single byte when the variant is unsupported', () => {
      // 这条守的是**双实现契约**：Python 镜像对同样的输入会抛错。JS 初版不抛、还改了字节
      // （edits=1、结果仍 unsupported），两侧行为分歧而没有任何测试抓到。
      //
      // 上游 transaction 确实还有 assertResult() 兜底，但那是别人的闸门；`mutate:true` 会在
      // 任何上游看到它之前就地留下半改的字节，所以 apply 自身必须先拒。
      const bytes = corpus(spec.breakEach[0][1])
      expect(spec.feature.detect(bytes).state).toBe(UNSUPPORTED)

      const before = Buffer.from(bytes)
      expect(() => spec.feature.apply(bytes)).toThrow(new RegExp(spec.code))
      expect(() => spec.feature.reverse(bytes)).toThrow(new RegExp(spec.code))
      // mutate 模式尤其重要：它没有副本可回退，一个字节都不能先写。
      expect(() => spec.feature.apply(bytes, { mutate: true })).toThrow(new RegExp(spec.code))
      expect(bytes.equals(before)).toBe(true)
    })

    if (spec.sharedAnchor) {
      test('sites sharing one anchor appear or vanish together, never independently', () => {
        // 这条是结构事实而非选择：共用锚点时「某一个站点 absent」不可能发生。把它钉住，
        // 免得将来有人给这两个站点写一个永远不会触发的 absent 分支。
        const kinds = (bytes) => new Set(spec.feature.observe_raw_sites(bytes).map((record) => record.kind))
        expect(kinds(corpus())).toEqual(new Set(spec.ids.map((id) => id.split(':')[1])))
        expect(kinds(corpus({ draft: '' })).size).toBe(0)
      })
    } else {
      test('absent placeholders still work for a site a future variant declares non-essential', () => {
        // absent 分支在当前配置下不可达。不给它测试缝就是死代码，而将来某个 variant 一旦把某
        // 站点标回非 essential，那段从未被测过的代码会立刻承重。
        const bytes = spec.absentCorpus()
        const raw = spec.feature.observe_raw_sites(bytes)
        expect(raw.some((record) => record.kind === spec.absentKind)).toBe(false)
        expect(raw.length).toBeGreaterThan(0)

        const substates = spec.testing.aggregateRecords(raw, bytes.length, spec.relaxedEssential)
        expect(substates.find((site) => site.id === `${spec.label}:${spec.absentKind}:absent`))
          .toMatchObject({ state: ABSENT, length: 0 })
      })
    }
  })

  describe(`${spec.label} round trip`, () => {
    test('apply then reverse restores the original bytes exactly', () => {
      const original = corpus()
      const applied = spec.feature.apply(original)
      expect(applied.edits).toBe(spec.ids.length)
      expect(applied.bytes.length).toBe(original.length)
      expect(applied.bytes.equals(original)).toBe(false)
      expect(spec.feature.detect(applied.bytes).state).toBe(PATCHED)

      const reversed = spec.feature.reverse(applied.bytes)
      // 精确逆向：替换区间都不含 minified 标识符，所以必须逐字节相等而不是「状态相同」。
      expect(reversed.bytes.equals(original)).toBe(true)
    })

    test('apply produces exactly the audited patched bytes', () => {
      expect(spec.feature.apply(corpus()).bytes.equals(spec.patchedCorpus())).toBe(true)
    })

    test('applying twice is a no-op', () => {
      const once = spec.feature.apply(corpus())
      const twice = spec.feature.apply(once.bytes)
      expect(twice.edits).toBe(0)
      expect(twice.bytes.equals(once.bytes)).toBe(true)
    })

    test('replay reproduces whatever it observed', () => {
      const bytes = corpus()
      const replayed = spec.feature.replay_substates(bytes, spec.feature.observe_substates(bytes))
      expect(replayed.edits).toBe(0)
      expect(replayed.bytes.equals(bytes)).toBe(true)
    })
  })

  describe(`${spec.label} windowed detection`, () => {
    test.skipIf(!existsSync(LIVE_BINARY))('windowed detection equals full detection on the live binary', () => {
      const reader = openFileReader(LIVE_BINARY)
      try {
        const ranges = spec.feature.probe_windows(reader)
        expect(ranges.length).toBeGreaterThan(0)
        // 正控：候选窗必须真的比整个文件小，否则「窗口化」是空话。
        const covered = ranges.reduce((sum, [start, end]) => sum + (end - start), 0)
        expect(covered).toBeLessThan(reader.size / 10)

        const windows = ranges.map(([start, end]) => ({ offset: start, bytes: reader.slice(start, end - start) }))
        const full = reader.slice(0, reader.size)
        const fullDetected = spec.feature.detect(full)

        // 不变量：windowed 与 full 的 state / 站点数 / substate identity 必须逐项相等。
        expect(spec.feature.detect_windows(windows).state).toBe(fullDetected.state)
        expect(spec.feature.detect_windows(windows).sites.length).toBe(fullDetected.sites)
        expect(normalizeSubstates(spec.feature, windows, reader.size))
          .toEqual(spec.feature.observe_substates(full))
        expect(spec.feature.observe_substates(full).map((site) => site.id)).toEqual(spec.ids)
      } finally {
        reader.close()
      }
    }, 120_000)
  })
}

describe('cross-window aggregation', () => {
  test('session-gc sites split across windows still match full detection', () => {
    const bytes = corpus()
    const split = Math.floor(bytes.length / 2)
    const windows = [
      { offset: 0, bytes: bytes.subarray(0, split) },
      { offset: split, bytes: bytes.subarray(split) },
    ]
    // 鉴别力正控：这条只有在站点**真的**分散到两个窗里时才在测跨窗聚合。
    const perWindow = windows.map((window) => sessionGcFeature.observe_raw_sites(window.bytes).length)
    expect(perWindow.filter((count) => count > 0).length).toBeGreaterThan(0)
    expect(Math.max(...perWindow)).toBeLessThanOrEqual(2)

    expect(normalizeSubstates(sessionGcFeature, windows, bytes.length))
      .toEqual(sessionGcFeature.observe_substates(bytes))
  })
})
