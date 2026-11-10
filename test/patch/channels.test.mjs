import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { channelsFeature } from '../../lib/patch/targets/claude/channels.mjs'
import { claudeFeatureRegistry } from '../../lib/patch/targets/claude/index.mjs'
import { sourceExecFeature } from '../../lib/patch/targets/claude/source-exec.mjs'
import { closeFeatures } from '../../lib/patch/core/dependencies.mjs'

const ROOT = path.resolve(import.meta.dir, '../..')
const VECTOR_ROOT = path.join(ROOT, 'contract', 'vectors', 'feature-claude-v1', 'fixtures')
const FIXTURE_ROOT = path.join(ROOT, 'exp', 'exact-replay', 'fixtures')
const input = JSON.parse(readFileSync(path.join(VECTOR_ROOT, 'channels-input.json'), 'utf8'))
const expected = JSON.parse(readFileSync(path.join(VECTOR_ROOT, 'channels-expected.json'), 'utf8'))
const cleanGolden = readFileSync(path.join(ROOT, 'contract', 'golden', 'claude-v1', 'synthetic-2.1.175-clean.bin'))

function support({ feature = 'clean', permissions = 'clean', capStrip = 'clean' } = {}) {
  return [
    feature === 'absent' ? '' : input.support[`essential_${feature}`],
    permissions === 'absent' ? '' : input.support[`permissions_${permissions}`],
    capStrip === 'absent' ? '' : input.support[`cap_strip_${capStrip}`],
  ].filter(Boolean).join(';')
}

function binary(decision, options) {
  return Buffer.from(`${decision};${support(options)}`, 'latin1')
}

describe('claude target registry', () => {
  test('registers every current feature in dependency order', () => {
    expect(claudeFeatureRegistry.names()).toEqual([
      'source-exec',
      'agent-model',
      'channels',
      'session-gc',
      'draft-retention',
      'worktree-admission',
    ])
    expect(Object.fromEntries(claudeFeatureRegistry.features().map((feature) => [feature.name, feature.requires]))).toEqual({
      'source-exec': [],
      'agent-model': ['source-exec'],
      channels: ['source-exec'],
      'session-gc': ['source-exec'],
      'draft-retention': ['source-exec'],
      'worktree-admission': ['source-exec'],
    })
  })
})

describe('channels feature', () => {
  test('finds the real decision and skips every tail register decoy', () => {
    const cases = [
      ['tail_register_decoy', 1],
      ['multiple_decoys', 2],
    ]
    for (const [name, decoys] of cases) {
      const decision = input[name].replace('REAL_DECISION', input.decision_clean)
      expect(channelsFeature.detect(binary(decision))).toEqual({ ...expected[name], decoys_skipped: decoys })
    }
  })

  test('classifies essential absence separately from optional best-effort absence', () => {
    expect(channelsFeature.detect(binary(input.decision_clean, { feature: 'absent' }))).toMatchObject({
      ...expected.essential_feature_flag_missing,
      state: 'unsupported',
    })
    expect(channelsFeature.detect(binary(input.decision_clean, { permissions: 'absent' }))).toMatchObject(expected.permissions_absent)
    expect(channelsFeature.detect(binary(input.decision_clean, { capStrip: 'absent' }))).toMatchObject(expected.cap_strip_absent)
  })

  // 2.1.222 起 cap-strip 条件多了第三个析取项，尾部从 `)))delete` 变成 `))delete`，且闭合位置越过了原来的 80 字节窗口。写死括号数与固定窗口的旧守卫因此在**每个**真机 build 上静默失配：站点判为 absent，detect 仍报 clean，apply 少打一处却报成功。这条用真机形态锁住该变体。
  test('locates the capability strip through the era disjunct added in 2.1.222', () => {
    const clean = binary(input.decision_clean, { capStrip: 'era_clean' })
    // 鉴别力正控：先证明夹具真的是新形态，否则这条会退化成又一次旧形态断言。
    const text = clean.toString('latin1')
    expect(text).toContain('protocolEra==="modern"))delete')
    expect(text).not.toContain(')))delete')

    const observed = channelsFeature.observe_substates(clean)
    const capStrip = observed.filter(({ id }) => id.startsWith('channels:cap-strip:'))
    expect(capStrip).toEqual([expect.objectContaining({ id: 'channels:cap-strip:0', state: 'clean', length: 2 })])
    // 翻转点必须落在第一个析取分隔符上，而不是 era 子句里的那个 `&&`。
    expect(clean.subarray(capStrip[0].offset, capStrip[0].offset + 3).toString('latin1')).toBe('||!')

    const applied = channelsFeature.apply(clean)
    expect(applied.bytes.length).toBe(clean.length)
    // 等长改写后该站点必须真的翻成 `&&!`，且能被重新观测为 patched。
    expect(applied.bytes.subarray(capStrip[0].offset, capStrip[0].offset + 3).toString('latin1')).toBe('&&!')
    expect(applied.bytes.toString('latin1')).toContain('protocolEra==="modern"))delete')
    const reobserved = channelsFeature.observe_substates(applied.bytes)
      .filter(({ id }) => id.startsWith('channels:cap-strip:'))
    expect(reobserved).toEqual([expect.objectContaining({ id: 'channels:cap-strip:0', state: 'patched' })])
  })

  // 翻转点若靠自由文本搜索，这些合法输入会让它选错字节或静默失效。锚点在而条件读不懂时必须**响亮** unsupported，不能退化成 optional absent——后者会让 apply 照常宣告 patched。
  // 前两条防的是「选错字节」；后五条防的是更隐蔽的一种：扫描器**假装读懂了**。`/[))delete]/` 是合法正则字面量，跳过字符串与注释的通用扫描器会在字符类内部读到假闭合，紧随其后的 `)delete` 又被正则内容满足，于是一个守卫着 `keep()` 的无关条件会被当成 cap-strip 改写。判据因此不是「认识更多构造」，而是把能藏起括号的构造逐出受审计字母表。
  test('refuses a capability strip whose condition does not match the audited grammar', () => {
    const cases = Object.entries(input.cap_strip_unparsable)
    // 鉴别力正控：语料必须非空且逐条命中，否则这条会退化成一次空跑。
    expect(cases.length).toBeGreaterThanOrEqual(7)
    cases.push(['条件长度超过扫描上限', `["claude/channel"]&&(!a()||!b()&&${'true&&'.repeat(800)}true))delete x["claude/channel"]`])
    for (const [label, support] of cases) {
      const bytes = Buffer.from(`${input.decision_clean};${input.support.essential_clean};${support}`, 'latin1')
      const snapshot = Buffer.from(bytes)
      // 鉴别力正控：锚点必须真的在，否则这条退化成「没有锚点」而不是「锚点在但读不懂」。
      expect(bytes.toString('latin1'), label).toContain('["claude/channel"]&&(')
      expect(channelsFeature.detect(bytes), label).toMatchObject({ state: 'unsupported', code: 'channels_cap_strip_unparsable' })
      expect(() => channelsFeature.apply(bytes), label).toThrow('channels_cap_strip_unparsable')
      // 拒绝之外还要证明它**没有动过字节**：误配的形态正是「照常改写，并在事后探测里继续报 patched」。
      expect(bytes, label).toEqual(snapshot)
      expect(channelsFeature.observe_substates(bytes).filter(({ id }) => id.startsWith('channels:cap-strip:')), label)
        .toEqual([expect.objectContaining({ state: 'absent' })])
    }
  })

  // 假闭合的判据不能只是「这几个反例变成 unsupported 了」——那只证明了它们被拒，没证明扫描器算对了闭合位置。这条断言真实闭合位置与被守卫的语句。
  test('closes the condition at the parenthesis the source actually closes', () => {
    const nested = binary(input.decision_clean, { capStrip: 'nested_call_clean' })
    const text = nested.toString('latin1')
    // 鉴别力正控：条件里必须真的有嵌套括号，否则「配对正确」与「数右括号」不可分辨。
    expect(text).toContain('!b$q(f(x))')

    const capStrip = channelsFeature.observe_substates(nested).filter(({ id }) => id.startsWith('channels:cap-strip:'))
    expect(capStrip).toEqual([expect.objectContaining({ state: 'clean', length: 2 })])
    expect(nested.subarray(capStrip[0].offset, capStrip[0].offset + 3).toString('latin1')).toBe('||!')
    // 被守卫的语句是 `delete`，闭合就落在它前面那个 `)` 上；正则误配那一支守卫的其实是 `keep()`。
    const anchor = text.indexOf('["claude/channel"]&&(')
    const close = text.indexOf('))delete', anchor)
    expect(close).toBeGreaterThan(capStrip[0].offset)
    expect(text.slice(anchor + 21, close)).toBe('!oYH()||!b$q(f(x))||s.type==="connected"&&s.protocolEra==="modern"')
  })

  // 标识符字符类不能写成 `\w`：两侧的 `\w` 外延不同（JS 只含 ASCII，Python `re` 默认按 Unicode 解释），而且 `\w[\w$]*` 恰好把合法的首字符 `$` 排除在外、又放进了非法的数字首字符。minified bundle 里 `$` 开头的名字是常态，被它误判就是一次纯粹的可用性损失。
  test('accepts a dollar-leading minified identifier at the flip anchor', () => {
    const clean = binary(input.decision_clean, { capStrip: 'dollar_ident_clean' })
    // 鉴别力正控：夹具必须真的以 `$` 开头，否则这条与普通形态不可分辨。
    expect(clean.toString('latin1')).toContain('&&(!$oYH()')

    const capStrip = channelsFeature.observe_substates(clean).filter(({ id }) => id.startsWith('channels:cap-strip:'))
    expect(capStrip).toEqual([expect.objectContaining({ id: 'channels:cap-strip:0', state: 'clean', length: 2 })])
    expect(clean.subarray(capStrip[0].offset, capStrip[0].offset + 3).toString('latin1')).toBe('||!')
    expect(channelsFeature.detect(clean)).toMatchObject({ state: 'clean' })
  })

  // 复核提出过给 `replay_substates` 补一道 unparsable 拒绝。实测下来那道闸门**打不中新靶子**：站点身份绑定已经挡住了唯一一种真实错配，补它只会把同一次拒绝换个错误码。这条把已有的绑定钉住，让它不能被静默放宽。
  test('refuses to replay a capability-strip state onto a binary whose grammar it cannot read', () => {
    const good = binary(input.decision_clean, { capStrip: 'era_clean' })
    const bad = Buffer.from(`${input.decision_clean};${input.support.essential_clean};${input.support.permissions_clean};${input.cap_strip_unparsable.regex_char_class}`, 'latin1')
    // 鉴别力正控：desired 必须真的断言了一个存在的 cap-strip 站点，而 baseline 侧必须真的读不懂。
    const desired = channelsFeature.observe_substates(good)
    expect(desired.filter(({ id }) => id === 'channels:cap-strip:0')).toHaveLength(1)
    expect(channelsFeature.observe_substates(bad).filter(({ id }) => id === 'channels:cap-strip:absent')).toHaveLength(1)
    expect(() => channelsFeature.replay_substates(bad, desired)).toThrow('substate_unreplayable')
  })

  test('supports helper-based capability checks while preserving the era gate', () => {
    const clean = binary(input.helper_era_clean)
    const status = channelsFeature.detect(clean)
    expect(status).toMatchObject({ state: expected.helper_era_clean.state, sites: expected.helper_era_clean.sites })

    const applied = channelsFeature.apply(clean)
    expect(applied.bytes.length).toBe(clean.length)
    expect(applied.bytes).toEqual(binary(input.helper_era_patched, {
      feature: 'patched',
      permissions: 'patched',
      capStrip: 'patched',
    }))
    const text = applied.bytes.toString('latin1')
    for (const kind of expected.helper_era_patched.preserved_kinds) expect(text).toContain(`kind:"${kind}"`)
    for (const kind of expected.helper_era_patched.removed_kinds) expect(text).not.toContain(`kind:"${kind}"`)
    expect(channelsFeature.detect(applied.bytes)).toMatchObject({
      state: expected.helper_era_patched.state,
      sites: expected.helper_era_patched.sites,
    })
  })

  test('rejects a helper-based capability variant without the era hard gate', () => {
    expect(channelsFeature.detect(binary(input.helper_without_era))).toMatchObject(expected.helper_without_era)
    expect(() => channelsFeature.apply(binary(input.helper_without_era))).toThrow('decision')
  })

  test('reports clean, patched, and mixed best-effort substates', () => {
    expect(channelsFeature.detect(binary(input.decision_clean))).toMatchObject({ state: 'clean' })
    expect(channelsFeature.detect(binary(input.decision_patched, { feature: 'patched', permissions: 'patched', capStrip: 'patched' }))).toMatchObject({ state: 'patched' })
    const mixed = binary(input.decision_patched, { feature: 'clean', permissions: 'patched', capStrip: 'clean' })
    const observed = channelsFeature.observe_substates(mixed)
    expect(Object.fromEntries(observed.map(({ id, state }) => [id, state]))).toEqual({
      'channels:decision:0': 'patched',
      'channels:feature-flag:0': 'clean',
      'channels:permissions:0': 'patched',
      'channels:cap-strip:0': 'clean',
    })
    expect(channelsFeature.detect(mixed)).toMatchObject({ state: 'mixed', sites: 4 })
  })

  test('apply changes all owned sites only and preserves the input by default', () => {
    const original = binary(input.decision_clean)
    const snapshot = Buffer.from(original)
    const applied = channelsFeature.apply(original)
    expect(original).toEqual(snapshot)
    expect(applied.bytes.length).toBe(original.length)
    expect(channelsFeature.detect(applied.bytes).state).toBe('patched')
    expect(applied.edits).toBe(4)

    const withSource = Buffer.concat([Buffer.from('// @bun @bytecode;'), original])
    const channelsOnly = channelsFeature.apply(withSource).bytes
    expect(channelsOnly.toString('latin1')).toContain('// @bun @bytecode')

    const mutable = binary(input.decision_clean)
    expect(channelsFeature.apply(mutable, { mutate: true }).bytes).toBe(mutable)
    expect(channelsFeature.detect(mutable).state).toBe('patched')
  })

  test('detects and applies every repeated owned site', () => {
    const repeated = Buffer.from(`${input.decision_clean};${input.decision_clean};${support()};${support()}`, 'latin1')
    const observed = channelsFeature.observe_substates(repeated)
    expect(observed.filter(({ id }) => id.startsWith('channels:decision:'))).toHaveLength(2)
    expect(observed.filter(({ id }) => id.startsWith('channels:feature-flag:'))).toHaveLength(2)
    expect(observed.filter(({ id }) => id.startsWith('channels:permissions:'))).toHaveLength(2)
    expect(observed.filter(({ id }) => id.startsWith('channels:cap-strip:'))).toHaveLength(2)
    expect(channelsFeature.detect(repeated).sites).toBe(8)
    const applied = channelsFeature.apply(repeated)
    expect(applied.edits).toBe(8)
    expect(channelsFeature.detect(applied.bytes).state).toBe('patched')
  })

  test('exactly replays mixed channels substates from the clean baseline', () => {
    const manifest = JSON.parse(readFileSync(path.join(FIXTURE_ROOT, 'manifest.json'), 'utf8'))
    const mixed = readFileSync(path.join(FIXTURE_ROOT, manifest.fixtures['mixed-replayable'].path))
    const observed = channelsFeature.observe_substates(mixed)
    expect(Object.fromEntries(observed.map(({ id, state }) => [id, state]))).toEqual({
      'channels:decision:0': 'patched',
      'channels:feature-flag:0': 'clean',
      'channels:permissions:0': 'patched',
      'channels:cap-strip:0': 'clean',
    })
    const replayed = channelsFeature.replay_substates(cleanGolden, observed).bytes
    const sourceReplayed = sourceExecFeature.replay_substates(replayed, sourceExecFeature.observe_substates(mixed)).bytes
    expect(sourceReplayed).toEqual(mixed)
    expect(() => channelsFeature.replay_substates(cleanGolden, [{ id: 'decision', offset: 999999, length: 1, state: 'patched' }])).toThrow('substate_unreplayable')

    const patched = channelsFeature.apply(Buffer.from(cleanGolden)).bytes
    const reverseDecision = channelsFeature.observe_substates(patched).map((site) => site.id.startsWith('channels:decision:') ? { ...site, state: 'clean' } : site)
    expect(() => channelsFeature.replay_substates(patched, reverseDecision)).toThrow('decision cannot be reversed')
  })

  test('matches every pinned target-set output byte for byte', () => {
    const manifest = JSON.parse(readFileSync(path.join(FIXTURE_ROOT, 'manifest.json'), 'utf8'))
    for (const target of manifest.target_sets) {
      const closed = closeFeatures(claudeFeatureRegistry, target.request_set)
      expect(closed).toEqual(target.closed_set)
      let actual = Buffer.from(cleanGolden)
      for (const name of closed) actual = claudeFeatureRegistry.get(name).apply(actual).bytes
      const pinned = readFileSync(path.resolve(FIXTURE_ROOT, manifest.fixtures[target.fixture].path))
      expect(actual, target.fixture).toEqual(pinned)
    }
  })
})