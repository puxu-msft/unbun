import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { cleanStates, claudeFeatureRegistry } from '../../lib/patch/targets/claude/index.mjs'
import { inspectClaudeBytes, normalizeSubstates, probeClaudeBinary } from '../../lib/patch/targets/claude/probe.mjs'
import { bufferReader } from '../../lib/io/raw-reader.mjs'

const ROOT = path.resolve(import.meta.dir, '../..')
const VECTOR_ROOT = path.join(ROOT, 'contract', 'vectors', 'feature-claude-v1', 'fixtures')
const GOLDEN_ROOT = path.join(ROOT, 'contract', 'golden', 'claude-v1')
const V2_GOLDEN_ROOT = path.join(ROOT, 'contract', 'golden', 'claude-v2')
const sourceInput = JSON.parse(readFileSync(path.join(VECTOR_ROOT, 'source-exec-input.json'), 'utf8'))
const agentInput = JSON.parse(readFileSync(path.join(VECTOR_ROOT, 'agent-model-input.json'), 'utf8'))
const channelsInput = JSON.parse(readFileSync(path.join(VECTOR_ROOT, 'channels-input.json'), 'utf8'))

function support({ feature = 'clean', permissions = 'clean', capStrip = 'clean' } = {}) {
  return [
    feature === 'absent' ? '' : channelsInput.support[`essential_${feature}`],
    permissions === 'absent' ? '' : channelsInput.support[`permissions_${permissions}`],
    capStrip === 'absent' ? '' : channelsInput.support[`cap_strip_${capStrip}`],
  ].filter(Boolean).join(';')
}

function channelsCase(decision, options) {
  return Buffer.from(`${decision};${support(options)}`, 'latin1')
}

function corpus() {
  const cases = []
  for (const [name, segments] of Object.entries(sourceInput.cases.find((entry) => entry.id === 'states').inputs)) {
    cases.push([`source-exec/${name}`, Buffer.from(segments.join('|'), 'latin1')])
  }
  for (const variant of agentInput.audited_variants) cases.push([`agent-model/${variant.id}`, Buffer.from(variant.ascii, 'latin1')])
  cases.push(['agent-model/unknown', Buffer.from(agentInput.unknown_variant, 'latin1')])
  cases.push(['agent-model/multiple', Buffer.from(agentInput.multiple_suffixes, 'latin1')])
  cases.push(['agent-model/known-and-unknown', Buffer.from(`${agentInput.multiple_suffixes};${agentInput.unknown_variant}`, 'latin1')])
  cases.push(['channels/tail-decoy', channelsCase(channelsInput.tail_register_decoy.replace('REAL_DECISION', channelsInput.decision_clean))])
  cases.push(['channels/multiple-decoys', channelsCase(channelsInput.multiple_decoys.replace('REAL_DECISION', channelsInput.decision_clean))])
  cases.push(['channels/clean', channelsCase(channelsInput.decision_clean)])
  cases.push(['channels/patched', channelsCase(channelsInput.decision_patched, { feature: 'patched', permissions: 'patched', capStrip: 'patched' })])
  cases.push(['channels/essential-missing', channelsCase(channelsInput.decision_clean, { feature: 'absent' })])
  cases.push(['channels/permissions-absent', channelsCase(channelsInput.decision_clean, { permissions: 'absent' })])
  cases.push(['channels/cap-strip-absent', channelsCase(channelsInput.decision_clean, { capStrip: 'absent' })])
  cases.push(['channels/mixed', channelsCase(channelsInput.decision_patched, { feature: 'clean', permissions: 'patched', capStrip: 'clean' })])
  cases.push(['golden/clean', readFileSync(path.join(GOLDEN_ROOT, 'synthetic-2.1.175-clean.bin'))])
  cases.push(['golden/patched', readFileSync(path.join(GOLDEN_ROOT, 'synthetic-2.1.175-all-patched.bin'))])
  cases.push(['golden-v2/clean', readFileSync(path.join(V2_GOLDEN_ROOT, 'synthetic-clean.bin'))])
  cases.push(['golden-v2/patched', readFileSync(path.join(V2_GOLDEN_ROOT, 'synthetic-all-patched.bin'))])
  return cases
}

function fullStatus(feature, bytes) {
  const detected = feature.detect(bytes)
  return {
    state: detected.state,
    sites: detected.sites,
    detail_codes: detected.code ? [detected.code] : [],
    substates: feature.observe_substates(bytes),
  }
}

function spyReader(bytes) {
  const reads = []
  let closes = 0
  return {
    size: bytes.length,
    reads,
    get closes() { return closes },
    slice(offset, length) {
      reads.push([offset, offset + length])
      return bytes.subarray(offset, offset + length)
    },
    close() { closes++ },
  }
}

function virtualBytes(testCase, start = 0, end = testCase.size) {
  const bytes = Buffer.alloc(end - start)
  for (const segment of testCase.segments) {
    const value = Buffer.from(segment.ascii, 'latin1')
    const overlapStart = Math.max(start, segment.offset)
    const overlapEnd = Math.min(end, segment.offset + value.length)
    if (overlapStart < overlapEnd) value.copy(bytes, overlapStart - start, overlapStart - segment.offset, overlapEnd - segment.offset)
  }
  return bytes
}

function sparseReader(testCase) {
  const reads = []
  let closes = 0
  return {
    size: testCase.size,
    reads,
    get closes() { return closes },
    slice(offset, length) {
      reads.push([offset, offset + length])
      return virtualBytes(testCase, offset, offset + length)
    },
    close() { closes++ },
  }
}

function fixedClock(values) {
  let index = 0
  return () => values[index++]
}

describe('Claude windowed probe', () => {
  test('inspects historical v1 bytes with new features unsupported and v2 bytes with all features clean', () => {
    const historical = readFileSync(path.join(GOLDEN_ROOT, 'synthetic-2.1.175-clean.bin'))
    expect(inspectClaudeBytes(historical)).toMatchObject({
      embeddedVersion: '2.1.175',
      states: {
        ...cleanStates(),
        'session-gc': 'unsupported',
        'draft-retention': 'unsupported',
        'worktree-admission': 'unsupported',
      },
      features: {
        'source-exec': { state: 'clean' },
        'agent-model': { state: 'clean' },
        channels: { state: 'clean' },
        'session-gc': { state: 'unsupported' },
        'draft-retention': { state: 'unsupported' },
        'worktree-admission': { state: 'unsupported' },
      },
    })

    const current = readFileSync(path.join(V2_GOLDEN_ROOT, 'synthetic-clean.bin'))
    expect(inspectClaudeBytes(current)).toMatchObject({
      embeddedVersion: '2.1.175',
      states: cleanStates(),
      features: Object.fromEntries(claudeFeatureRegistry.names().map((name) => [name, { state: 'clean' }])),
    })
  })

  test('matches full state, sites, detail codes, and substates across the frozen contract corpus', () => {
    for (const [name, bytes] of corpus()) {
      const reader = spyReader(bytes)
      const result = probeClaudeBinary(`/virtual/${name}`, {
        openReader: () => reader,
        now: fixedClock([0, 1, 2, 3, 4, 5]),
      })
      expect(result.features, name).toEqual(Object.fromEntries(
        claudeFeatureRegistry.features().map((feature) => [feature.name, fullStatus(feature, bytes)]),
      ))
      expect(reader.closes, name).toBe(1)
      if (name.startsWith('golden')) expect(result.version, name).toBe('2.1.175')
    }
  })

  test('keeps windowed substate identities equal to full detection for single-site kinds', () => {
    // 回归：normalizeSubstates 曾在某 kind 只有一个站点时丢掉序号（windowed 得
    // `agent-model:schema`，full 得 `agent-model:schema:0`），并靠各 feature 的
    // `sites.length === 1 → null` 守卫回落 full detect 来掩盖。守卫一旦移除，id 分歧
    // 会经 validateReplay 的 identity 比较炸成 substate_unreplayable。
    // absent 占位（`channels:*:absent`）不带数字序号，归一化必须豁免它们，否则会被
    // 补成 `...:absent:0`。
    for (const [name, bytes] of corpus()) {
      for (const feature of claudeFeatureRegistry.features()) {
        const windows = (feature.probe_windows(bufferReader(bytes)) ?? []).map(([start, end]) => ({
          offset: start,
          bytes: bytes.subarray(start, end),
        }))
        if (windows.length === 0) continue
        expect(normalizeSubstates(feature, windows).map((record) => record.id), `${name}/${feature.name}`)
          .toEqual(feature.observe_substates(bytes).map((record) => record.id))
      }
    }
  })

  test('discovers source-exec tags in the middle of a large binary', () => {
    // 覆盖盲区回归：discovery 曾只扫首尾各 32MB，中段的 `// @bun` 标记会被静默漏掉——而
    // candidatesComplete 只检查候选是否跨越边界、不检查「有没有没扫过的区域」，所以连
    // fail-closed 回落都不会触发，直接违反「不允许返回较少站点的快速近似」。
    const testCase = {
      size: 200_000_000,
      segments: [
        { offset: 1000, ascii: '// @bun @bytecode' },
        { offset: 100_000_000, ascii: '// @bun @bytecode' },
        { offset: 199_000_000, ascii: '// @bun @bytecode' },
      ],
    }
    const reader = sparseReader(testCase)
    const result = probeClaudeBinary('/virtual/mid-file-claude', {
      features: [claudeFeatureRegistry.get('source-exec')],
      openReader: () => reader,
      now: fixedClock([0, 1, 2, 3]),
    })

    expect(result.features['source-exec']).toEqual(fullStatus(claudeFeatureRegistry.get('source-exec'), virtualBytes(testCase)))
    expect(result.features['source-exec'].sites).toBe(3)
  })

  test('matches full detection for every sparse source-exec boundary vector', () => {
    const cases = sourceInput.cases.filter((entry) => entry.segments)
    for (const testCase of cases) {
      const reader = sparseReader(testCase)
      const result = probeClaudeBinary(`/virtual/${testCase.id}`, {
        openReader: () => reader,
        now: fixedClock([0, 1, 2, 3, 4, 5]),
      })
      const full = virtualBytes(testCase)
      expect(result.features['source-exec'], testCase.id).toEqual(fullStatus(claudeFeatureRegistry.get('source-exec'), full))
      expect(reader.closes, testCase.id).toBe(1)
    }
  // 超时按工作量给：四个虚拟二进制合计约 390MB，每个都要物化成整块再对全部 feature 跑 full detect。2026-11-04 实测单跑 5.1–6.0s，改动前的实现同样约 5.3s，默认 5s 等于掷硬币，失败时只报超时、看不出根因。
  }, 60_000)

  test('opens once, merges overlapping ranges globally, and exposes deterministic profile timing', () => {
    const bytes = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz', 'latin1')
    const reader = spyReader(bytes)
    let opens = 0
    const features = [
      windowFeature('left', [[0, 12], [20, 24]]),
      windowFeature('right', [[8, 20], [23, 30]]),
    ]

    const result = probeClaudeBinary('/virtual/claude', {
      features,
      openReader: () => { opens++; return reader },
      now: fixedClock([100, 102, 105, 109, 114]),
    })

    expect(opens).toBe(1)
    expect(reader.closes).toBe(1)
    expect(reader.reads).toEqual([[0, 30]])
    expect(result).toMatchObject({
      version: null,
      size: bytes.length,
      timing: {
        version_ms: 2,
        features_ms: 12,
        total_ms: 14,
        by_feature_ms: { left: 3, right: 4 },
      },
    })
  })

  test('uses large ranges only for discovery and gives detect_windows bounded candidate slices', () => {
    const testCase = {
      size: 250_000_000,
      segments: [
        { offset: 1000, ascii: '// @bun @bytecode' },
        { offset: 249_999_000, ascii: '// @bun @bytecode' },
      ],
    }
    const reader = sparseReader(testCase)
    const source = claudeFeatureRegistry.get('source-exec')
    const detectedLengths = []
    const feature = {
      ...source,
      detect_windows(windows) {
        detectedLengths.push(...windows.map((window) => window.bytes.length))
        return source.detect_windows(windows)
      },
    }

    const result = probeClaudeBinary('/virtual/large-claude', {
      features: [feature],
      openReader: () => reader,
      now: fixedClock([0, 1, 2, 3]),
    })

    // census 分块扫描整个文件，但**只解码**锚点附近的小窗：真正要钉住的是交给
    // detect_windows 的字节量有界，而不是 discovery 读了哪几段。
    expect(reader.reads).not.toContainEqual([0, testCase.size])
    expect(detectedLengths).toHaveLength(2)
    expect(Math.max(...detectedLengths)).toBeLessThanOrEqual(16_018)
    expect(result.features['source-exec'].sites).toBe(2)
  })

  test('detects a source tag sitting on the old 32MB discovery boundary without a full read', () => {
    // 这条曾钉住「候选跨越 32MB discovery 边界 → 回落整读」。全文件 census 之后不再有
    // discovery 边界可跨，该站点被直接命中；保留此用例是因为这个 offset 仍是历史上的回归点。
    const testCase = {
      size: 100_000_000,
      segments: [{ offset: 31_999_990, ascii: '// @bun @bytecode' }],
    }
    const reader = sparseReader(testCase)

    const result = probeClaudeBinary('/virtual/boundary-claude', {
      features: [claudeFeatureRegistry.get('source-exec')],
      openReader: () => reader,
      now: fixedClock([0, 1, 2, 3]),
    })

    expect(result.features['source-exec']).toEqual(fullStatus(claudeFeatureRegistry.get('source-exec'), virtualBytes(testCase)))
    expect(result.features['source-exec'].sites).toBe(1)
    expect(reader.reads).not.toContainEqual([0, testCase.size])
  })

  test('falls back when a non-source candidate extends beyond its discovery cache', () => {
    const variant = agentInput.audited_variants[0].ascii
    const tailStart = 100_000_000 - 64 * 1024 * 1024
    const testCase = {
      size: 100_000_000,
      segments: [{ offset: tailStart + 10, ascii: variant }],
    }
    const reader = sparseReader(testCase)

    const result = probeClaudeBinary('/virtual/agent-boundary-claude', {
      features: [claudeFeatureRegistry.get('agent-model')],
      openReader: () => reader,
      now: fixedClock([0, 1, 2, 3]),
    })

    expect(reader.reads).toEqual([[tailStart, 100_000_000], [0, 100_000_000]])
    expect(result.features['agent-model'].state).toBe('clean')
    expect(result.features['agent-model'].sites).toBe(1)
  })

  test('aggregates distant channels candidate windows without decoding their gap', () => {
    const compact = channelsCase(channelsInput.decision_clean)
    const separators = [
      Buffer.from('tengu_harbor",!', 'latin1'),
      Buffer.from('tengu_harbor_permissions",!', 'latin1'),
      Buffer.from('["claude/channel"]&&(', 'latin1'),
    ]
    const parts = []
    let start = 0
    for (const separator of separators) {
      const offset = compact.indexOf(separator, start)
      parts.push(compact.subarray(start, offset), Buffer.alloc(7_000_000, 0x78))
      start = offset
    }
    parts.push(compact.subarray(start))
    const bytes = Buffer.concat(parts)
    const reader = spyReader(bytes)
    const channels = claudeFeatureRegistry.get('channels')
    const detectedLengths = []
    let windowed
    const feature = {
      ...channels,
      detect_windows(windows) {
        detectedLengths.push(...windows.map((window) => window.bytes.length))
        windowed = channels.detect_windows(windows)
        return windowed
      },
    }

    const result = probeClaudeBinary('/virtual/distant-channels', {
      features: [feature],
      openReader: () => reader,
      now: fixedClock([0, 1, 2, 3]),
    })

    expect(result.features.channels).toEqual(fullStatus(channels, bytes))
    expect(detectedLengths.length).toBeGreaterThan(1)
    expect(detectedLengths.reduce((sum, length) => sum + length, 0)).toBeLessThanOrEqual(80_000)
    // 此前这条测试是 false green：它只因为 detect_windows 返回 null、probe 回落整读才通过，
    // 从未证明窗口化路径真的成立。这个 fixture 只有 21MB（不足 64MB 尾窗阈值），discovery
    // 窗本就覆盖全文件，「有没有整读」区分不出快慢路径；改为钉住 detect_windows 必须给出
    // 结论——返回 null 就等于回落 full detect。
    expect(windowed).not.toBeNull()
  })

  // 候选窗是从**已成功解析的站点**生成的，而「锚点在而条件读不懂」不产生站点。于是一个离其余站点足够远的 malformed 锚点连同它的 unsupported 信号一起被投影掉：full detect 报 unsupported，走候选窗的生产路径报 clean——生产 status 的 fail-closed 声称因此不成立，而 Python 侧（把该锚点列进了 discovery anchors）报 unsupported，两个实现在同一份合法输入上直接分歧。
  test('reports the same unsupported grammar drift as full detection when the bad anchor is far from every site', () => {
    const compact = channelsCase(channelsInput.decision_clean)
    const malformed = Buffer.from(`;${channelsInput.cap_strip_unparsable.regex_char_class}`, 'latin1')
    // 间距必须大于候选半径，否则真实站点的候选窗会顺带盖住它，这条就退化成一次普通探测。
    const gap = Buffer.alloc(30_000, 0x78)
    const bytes = Buffer.concat([compact, gap, malformed])
    const channels = claudeFeatureRegistry.get('channels')

    const full = fullStatus(channels, bytes)
    // 鉴别力正控：full detect 必须真的看到这次漂移，否则「两者相等」只是两个 clean 相等。
    expect(full.state).toBe('unsupported')
    expect(full.detail_codes).toEqual(['channels_cap_strip_unparsable'])

    const result = probeClaudeBinary('/virtual/far-malformed-anchor', {
      features: [channels],
      openReader: () => spyReader(bytes),
      now: fixedClock([0, 1, 2, 3]),
    })
    expect(result.features.channels).toEqual(full)
    // 诊断哨兵只用于把候选窗拉到那个锚点上，不得泄漏成对外 substate。
    expect(result.features.channels.substates.map((substate) => substate.id))
      .toEqual(['channels:decision:0', 'channels:feature-flag:0', 'channels:permissions:0', 'channels:cap-strip:0'])
  })

  test('falls back when candidates are incomplete and shares one full read across features', () => {
    const bytes = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz', 'latin1')
    const reader = spyReader(bytes)
    const features = [
      windowFeature('partial-a', [[2, 8]], { incomplete: true }),
      windowFeature('partial-b', [[6, 12]], { incomplete: true }),
    ]

    const result = probeClaudeBinary('/virtual/claude', {
      features,
      openReader: () => reader,
      now: fixedClock([0, 1, 2, 3, 4]),
    })

    expect(reader.reads).toEqual([[2, 12], [0, bytes.length]])
    expect(result.features['partial-a'].sites).toBe(bytes.length)
    expect(result.features['partial-b'].sites).toBe(bytes.length)
    expect(reader.closes).toBe(1)
  })

  test('closes the sole reader when probing throws', () => {
    const reader = spyReader(Buffer.from('fixture'))
    const broken = windowFeature('broken', [[0, 2]])
    broken.detect_windows = () => { throw new Error('probe failed') }
    expect(() => probeClaudeBinary('/virtual/claude', {
      features: [broken],
      openReader: () => reader,
      now: fixedClock([0, 1, 2]),
    })).toThrow('probe failed')
    expect(reader.closes).toBe(1)
  })
})

function windowFeature(name, windows, { incomplete = false } = {}) {
  return {
    name,
    probe_windows: () => windows,
    detect_windows: (slices) => incomplete ? null : { state: 'clean', sites: slices.reduce((sum, slice) => sum + slice.bytes.length, 0) },
    detect: (bytes) => ({ state: 'clean', sites: bytes.length }),
    observe_substates: () => [],
  }
}