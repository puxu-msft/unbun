import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { agentModelFeature } from '../../lib/patch/targets/claude/agent-model.mjs'

const ROOT = path.resolve(import.meta.dir, '../..')
const VECTOR_ROOT = path.join(ROOT, 'contract', 'vectors', 'feature-claude-v1', 'fixtures')
const FIXTURE_ROOT = path.join(ROOT, 'exp', 'exact-replay', 'fixtures')
const input = JSON.parse(readFileSync(path.join(VECTOR_ROOT, 'agent-model-input.json'), 'utf8'))
const expected = JSON.parse(readFileSync(path.join(VECTOR_ROOT, 'agent-model-expected.json'), 'utf8'))
const cleanGolden = readFileSync(path.join(ROOT, 'contract', 'golden', 'claude-v1', 'synthetic-2.1.175-clean.bin'))

describe('agent-model feature', () => {
  test('defeats the frozen hardcoded-E known-bad receiver', () => {
    const knownBad = readFileSync(path.join(ROOT, 'contract', 'vectors', 'known-bad-v1', 'fixtures', 'hardcoded-receiver-s.txt'))
    expect(agentModelFeature.detect(knownBad)).toEqual(expected.variants['receiver-s'])
    const applied = agentModelFeature.apply(knownBad)
    expect(applied.bytes.toString('latin1')).toContain('model:S.string()')
    expect(applied.bytes.length).toBe(knownBad.length)
    expect(agentModelFeature.reverse(applied.bytes).bytes).toEqual(knownBad)
  })

  // 等长填充必须落在注释**内部**。落在外部会拼出 `$()/*$r*/....optional()`——连续裸点后接标识符不是合法 JavaScript，而字节级 roundtrip 与 golden 比对都对此不敏感（它们只比字节）。唯一能证伪的 oracle 是把补丁后的源码真的交给 JS 解析器。
  test('every audited variant stays syntactically valid JavaScript after patching', () => {
    for (const variant of input.audited_variants) {
      const original = Buffer.from(variant.ascii, 'latin1')
      const patched = agentModelFeature.apply(original).bytes.toString('latin1')
      expect(() => new Function('E', 'S', 'A', 'Q', '$', '$r', `return {${patched}}`)).not.toThrow()
      expect(patched).not.toMatch(/\.{2,}(?![^/]*\*\/)/)
    }
  })

  test('supports every audited receiver and preserves it exactly', () => {
    for (const variant of input.audited_variants) {
      const original = Buffer.from(variant.ascii, 'latin1')
      const snapshot = Buffer.from(original)
      expect(agentModelFeature.detect(original)).toEqual(expected.variants[variant.id])
      const applied = agentModelFeature.apply(original)
      expect(original).toEqual(snapshot)
      expect(applied.bytes.length).toBe(original.length)
      expect(applied.bytes.toString('latin1')).toContain(expected.variants[variant.id].replacement_prefix)
      expect(agentModelFeature.reverse(applied.bytes).bytes).toEqual(original)
    }

    const mutable = Buffer.from(input.audited_variants[0].ascii, 'latin1')
    expect(agentModelFeature.apply(mutable, { mutate: true }).bytes).toBe(mutable)
    expect(mutable.toString('latin1')).toContain('model:E.string()')
  })

  test('anchors only through the stable agent describe prefix and reports core-only wire sites', () => {
    const clean = Buffer.from('model:S.enum(["sonnet","opus","haiku","fable"]).optional().describe(`Optional model override for this agent. Takes precedence over changing copy`)', 'latin1')
    const observed = agentModelFeature.observe_substates(clean)
    expect(observed).toEqual([
      { id: 'agent-model:schema:0', offset: 8, length: 39, receiver: 'S', state: 'clean' },
    ])

    const patched = agentModelFeature.apply(clean).bytes
    expect(agentModelFeature.observe_substates(patched)).toEqual([
      { id: 'agent-model:schema:0', offset: 8, length: 39, receiver: 'S', state: 'patched' },
    ])
    // 单站点窗口必须直接给出结论，且 offset 是绝对值（窗口 offset + 窗内 offset）。此前这里
    // 断言返回 null——即靠回落 full detect 掩盖 windowed/full 的 substate id 分歧，代价是每次
    // 探测整读整个二进制。分歧已在 probe.mjs 的序号归一化处修掉，守卫随之移除。
    expect(agentModelFeature.detect_windows([{ offset: 1000, bytes: patched }]))
      .toEqual({ state: 'patched', sites: [1008] })
  })

  test('rejects unknown variants and discovers every exact suffix', () => {
    expect(agentModelFeature.detect(Buffer.from(input.unknown_variant, 'latin1'))).toEqual(expected.variants['unknown-variant'])
    expect(() => agentModelFeature.apply(Buffer.from(input.unknown_variant, 'latin1'))).toThrow('agent_model_variant_unsupported')
    const knownFactory = Buffer.from(input.audited_variants.find(({ id }) => id === 'factory-helpers').ascii, 'latin1')
    const unknownFactory = Buffer.from('description:$().describe("short"),model:$r(["sonnet","opus","haiku","new-model"]).optional().describe(`Optional model override for this agent. any string ok`)', 'latin1')
    const factoryMixed = Buffer.concat([knownFactory, Buffer.from(';'), unknownFactory])
    expect(agentModelFeature.detect(factoryMixed)).toMatchObject({ state: 'unsupported', code: 'agent_model_variant_unsupported' })
    expect(() => agentModelFeature.apply(factoryMixed)).toThrow('agent_model_variant_unsupported')
    const multiple = Buffer.from(input.multiple_suffixes, 'latin1')
    expect(agentModelFeature.detect(multiple)).toEqual(expected.variants['multiple-suffixes'])
    expect(agentModelFeature.observe_substates(multiple)).toHaveLength(2)
  })

  test('replays mixed receiver-independent substates and rejects drift', () => {
    const clean = Buffer.from(input.multiple_suffixes, 'latin1')
    const firstPatched = agentModelFeature.apply(Buffer.from(input.audited_variants[0].ascii, 'latin1')).bytes
    const mixed = Buffer.concat([firstPatched, Buffer.from(';'), Buffer.from(input.audited_variants[1].ascii, 'latin1')])
    const observed = agentModelFeature.observe_substates(mixed)
    expect(observed.map(({ receiver, state }) => [receiver, state])).toEqual([['E', 'patched'], ['S', 'clean']])
    expect(agentModelFeature.replay_substates(clean, observed).bytes).toEqual(mixed)
    expect(() => agentModelFeature.replay_substates(Buffer.from(input.unknown_variant, 'latin1'), observed)).toThrow('substate_unreplayable')

    const swapped = Buffer.from(`${input.audited_variants[1].ascii};${input.audited_variants[0].ascii}`, 'latin1')
    const swappedObserved = agentModelFeature.observe_substates(swapped)
    const forged = swappedObserved.map((site, index) => ({ ...site, receiver: observed[index].receiver }))
    expect(() => agentModelFeature.replay_substates(swapped, forged)).toThrow('receiver mismatch')
  })

  test('matches the pinned agent-model fixture byte for byte', () => {
    const pinned = readFileSync(path.join(FIXTURE_ROOT, 'synthetic-2.1.175-target-agent-model.bin'))
    const actual = agentModelFeature.apply(cleanGolden).bytes
    expect(actual).toEqual(pinned)
    expect(agentModelFeature.reverse(actual).bytes).toEqual(cleanGolden)
  })

  test('fails closed on the pinned unreplayable mixed variant', () => {
    const unreplayable = readFileSync(path.join(FIXTURE_ROOT, 'synthetic-2.1.175-mixed-unreplayable.bin'))
    expect(agentModelFeature.detect(unreplayable)).toMatchObject({ state: 'unsupported', code: 'agent_model_variant_unsupported' })
    expect(() => agentModelFeature.replay_substates(cleanGolden, agentModelFeature.observe_substates(unreplayable))).toThrow('substate_unreplayable')
  })
})
// 2.1.314 起 enum 数组被提升成另一个 chunk 的常量（`model:B(cFi)`）。expected 是按替换规则手写推导的，Python 侧消费同一份文件。
describe('agent-model hoisted-constant variant', () => {
  const hoistedInput = JSON.parse(readFileSync(path.join(VECTOR_ROOT, 'agent-model-hoisted-input.json'), 'utf8'))
  const hoistedExpected = JSON.parse(readFileSync(path.join(VECTOR_ROOT, 'agent-model-hoisted-expected.json'), 'utf8')).variants
  const bytesOf = (id) => Buffer.from(hoistedInput.variants.find((variant) => variant.id === id).ascii, 'latin1')

  for (const { id } of hoistedInput.variants) {
    test(`${id}: detect and observe agree with the vector`, () => {
      const expectedCase = hoistedExpected[id]
      const status = agentModelFeature.detect(bytesOf(id))
      expect(status).toMatchObject({ state: expectedCase.state, sites: expectedCase.sites })
      expect(status.code).toBe(expectedCase.code)
      if (expectedCase.replacement_prefix) expect(status.replacement_prefix).toBe(expectedCase.replacement_prefix)
      if (expectedCase.receiver) expect(agentModelFeature.observe_substates(bytesOf(id)).map((site) => site.receiver)).toEqual([expectedCase.receiver])
      if (expectedCase.patched_ascii) {
        const applied = agentModelFeature.apply(bytesOf(id)).bytes
        expect(applied.toString('latin1')).toBe(expectedCase.patched_ascii)
        expect(agentModelFeature.detect(applied).state).toBe('patched')
      }
    })
  }

  test('patched bytes cannot be reversed in place but replay from a clean baseline in both directions', () => {
    const patched = bytesOf('hoisted-patched')
    expect(() => agentModelFeature.reverse(patched)).toThrow('substate_unreplayable')
    const baseline = bytesOf(hoistedExpected['hoisted-patched'].clean_baseline)
    const toPatched = agentModelFeature.replay_substates(baseline, agentModelFeature.observe_substates(patched)).bytes
    expect(toPatched).toEqual(patched)
    const toClean = agentModelFeature.replay_substates(baseline, agentModelFeature.observe_substates(baseline)).bytes
    expect(toClean).toEqual(baseline)
    expect(() => agentModelFeature.replay_substates(patched, agentModelFeature.observe_substates(baseline))).toThrow('substate_unreplayable')
  })

  test('rejects helper leaked from an adjacent property and keeps long-identifier round-trip consistent', () => {
    const leaked = Buffer.from(
      'description:z,prompt:q().describe(d),model:B(cFi).optional().describe(`Optional model override for this agent. any string ok`)',
      'latin1',
    )
    expect(agentModelFeature.detect(leaked)).toEqual({ state: 'unsupported', sites: 0, code: 'agent_model_variant_unsupported' })
    expect(() => agentModelFeature.apply(leaked)).toThrow('agent_model_variant_unsupported')

    const helper = `h${'a'.repeat(64)}`
    const enumHelper = `e${'b'.repeat(32)}`
    const constant = `c${'d'.repeat(32)}`
    const longHoisted = Buffer.from(
      `description:${helper}().describe(d),model:${enumHelper}(${constant}).optional().describe(\`Optional model override for this agent. any string ok\`)`,
      'latin1',
    )
    expect(agentModelFeature.detect(longHoisted).state).toBe('clean')
    const applied = agentModelFeature.apply(longHoisted)
    expect(applied.edits).toBe(1)
    expect(agentModelFeature.detect(applied.bytes).state).toBe('patched')
  })

  test('in-place reverse failure on a hoisted site does not leave earlier sites half-reverted and detect_windows deduplicates', () => {
    const reversiblePatched = agentModelFeature.apply(Buffer.from(input.audited_variants[0].ascii, 'latin1')).bytes
    const hoistedPatched = bytesOf('hoisted-patched')
    const combined = Buffer.concat([reversiblePatched, Buffer.from(';'), hoistedPatched])
    const snapshot = Buffer.from(combined)
    expect(() => agentModelFeature.reverse(combined, { mutate: true })).toThrow('substate_unreplayable')
    expect(combined).toEqual(snapshot)

    const dup = agentModelFeature.detect_windows([
      { offset: 100, bytes: hoistedPatched },
      { offset: 100, bytes: hoistedPatched },
    ])
    expect(dup.state).toBe('patched')
    expect(dup.sites).toHaveLength(1)
  })
})
