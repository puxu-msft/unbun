import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

import { probeClaudeBinary } from '../../lib/patch/targets/claude/probe.mjs'
import { sourceExecFeature } from '../../lib/patch/targets/claude/source-exec.mjs'

const ROOT = path.resolve(import.meta.dir, '../..')
const VECTOR_ROOT = path.join(ROOT, 'contract', 'vectors', 'feature-claude-v1', 'fixtures')
const FIXTURE_ROOT = path.join(ROOT, 'exp', 'exact-replay', 'fixtures')
const input = JSON.parse(readFileSync(path.join(VECTOR_ROOT, 'source-exec-input.json'), 'utf8'))
const expected = JSON.parse(readFileSync(path.join(VECTOR_ROOT, 'source-exec-expected.json'), 'utf8'))
const cleanGolden = readFileSync(path.join(ROOT, 'contract', 'golden', 'claude-v1', 'synthetic-2.1.175-clean.bin'))
const graphExpected = JSON.parse(readFileSync(path.join(VECTOR_ROOT, 'source-exec-graph-expected.json'), 'utf8'))
const graphBytes = (name) => readFileSync(path.join(VECTOR_ROOT, graphExpected.cases[name].file))
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

function bytes(parts) {
  return Buffer.from(parts.join('|'), 'latin1')
}

describe('source-exec feature', () => {
  test('matches every frozen state vector and reports every site', () => {
    const states = input.cases.find((entry) => entry.id === 'states').inputs
    for (const [name, segments] of Object.entries(states)) {
      expect(sourceExecFeature.detect(bytes(segments))).toEqual(expected.results[name])
    }
  })

  test('censuses anchors across the whole file and detects absolute offsets in windows', () => {
    // discovery 不再是「首尾各 32MB」的固定窗，而是全文件锚点 census + 每个命中开 ±8,000 小窗。
    // 只给 size、没有 reader 时无法 census，退回整窗由调用方保证完整性。
    expect(sourceExecFeature.probe_windows({ size: 80_000_000 })).toEqual([[0, 80_000_000]])

    const tag = Buffer.from('// @bun @bytecode', 'latin1')
    const bytes = Buffer.alloc(80_000_000)
    tag.copy(bytes, 32)
    tag.copy(bytes, 40_000_000)   // 中段：旧的首尾窗口会漏掉它
    tag.copy(bytes, 79_999_000)
    const reader = { size: bytes.length, slice: (offset, length) => bytes.subarray(offset, offset + length) }
    expect(sourceExecFeature.probe_windows(reader)).toEqual([
      [0, 8_050],
      [39_992_000, 40_008_018],
      [79_991_000, 80_000_000],
    ])

    const windows = [
      { offset: 0, bytes: Buffer.concat([Buffer.alloc(32), tag]) },
      { offset: 79_999_000, bytes: tag },
    ]
    expect(sourceExecFeature.detect_windows(windows)).toEqual(expected.results['first-tail-multi-tag'])
  })

  test('apply and reverse are equal-length, immutable by default, and optionally mutable', () => {
    const original = bytes(['// @bun @bytecode', '// @bun @source__'])
    const snapshot = Buffer.from(original)
    const applied = sourceExecFeature.apply(original)
    expect(original).toEqual(snapshot)
    expect(applied.bytes.length).toBe(original.length)
    expect(sourceExecFeature.detect(applied.bytes)).toEqual({ state: 'patched', sites: 2 })
    expect(sourceExecFeature.reverse(applied.bytes).bytes).toEqual(bytes(['// @bun @bytecode', '// @bun @bytecode']))

    const mutable = Buffer.from('// @bun @bytecode', 'latin1')
    const result = sourceExecFeature.apply(mutable, { mutate: true })
    expect(result.bytes).toBe(mutable)
    expect(mutable.toString('latin1')).toBe('// @bun @source__')

    const replayMutable = bytes(['// @bun @bytecode', '// @bun @bytecode'])
    const desired = sourceExecFeature.observe_substates(applied.bytes)
    expect(sourceExecFeature.replay_substates(replayMutable, desired, { mutate: true }).bytes).toBe(replayMutable)
    expect(replayMutable).toEqual(applied.bytes)
  })

  test('observes and exactly replays mixed substates', () => {
    const mixed = bytes(['// @bun @bytecode', '// @bun @source__'])
    const observed = sourceExecFeature.observe_substates(mixed)
    expect(observed).toEqual([
      { id: 'source-exec:tag:0', offset: 7, length: 10, state: 'clean' },
      { id: 'source-exec:tag:1', offset: 25, length: 10, state: 'patched' },
    ])
    expect(sourceExecFeature.replay_substates(bytes(['// @bun @bytecode', '// @bun @bytecode']), observed).bytes).toEqual(mixed)
    expect(() => sourceExecFeature.replay_substates(mixed, [{ ...observed[0], state: 'unknown' }, observed[1]])).toThrow('substate_unreplayable')
  })

  test('matches the pinned source-exec fixture byte for byte', () => {
    const pinned = readFileSync(path.join(FIXTURE_ROOT, 'synthetic-2.1.175-target-source-exec.bin'))
    const actual = sourceExecFeature.apply(cleanGolden).bytes
    expect(actual).toEqual(pinned)
    expect(sourceExecFeature.reverse(actual).bytes).toEqual(cleanGolden)
  })
})

// semantics v2：Bun 1.4.x 的 linked bytecode payload 下，tag 翻转没有运行时效果，真正的开关是模块记录的 bytecode length。
// 这组用例的 expected 来自独立生成器（不 import 任何一侧实现），Python 侧消费同一份文件。
describe('source-exec module-graph records', () => {
  for (const [name, expectedCase] of Object.entries(graphExpected.cases)) {
    test(`${name}: detect, substates and whole-file windows agree with the generator`, () => {
      const bytes = graphBytes(name)
      expect(sha256(bytes)).toBe(expectedCase.sha256)
      const status = { state: expectedCase.state, sites: expectedCase.sites }
      if (expectedCase.code) status.code = expectedCase.code
      expect(sourceExecFeature.detect(bytes)).toEqual(status)
      expect(sourceExecFeature.observe_substates(bytes)).toEqual(expectedCase.substates)
      const windowed = sourceExecFeature.detect_windows([{ offset: 0, bytes }])
      expect(windowed.state).toBe(expectedCase.state)
      expect(windowed.code).toBe(expectedCase.code ?? undefined)
    })
  }

  test('apply and reverse reproduce the generator transforms byte for byte', () => {
    for (const [from, to] of Object.entries(graphExpected.transforms.apply)) {
      expect(sha256(sourceExecFeature.apply(graphBytes(from)).bytes), `apply ${from}`).toBe(graphExpected.cases[to].sha256)
    }
    for (const [from, to] of Object.entries(graphExpected.transforms.reverse)) {
      expect(sha256(sourceExecFeature.reverse(graphBytes(from)).bytes), `reverse ${from}`).toBe(graphExpected.cases[to].sha256)
    }
  })

  test('replays a single bytecode record without touching the others', () => {
    const clean = graphBytes('graph-clean')
    const desired = sourceExecFeature.observe_substates(graphBytes('graph-one-record'))
    const replayed = sourceExecFeature.replay_substates(clean, desired)
    expect(sha256(replayed.bytes)).toBe(graphExpected.cases['graph-one-record'].sha256)
    expect(replayed.edits).toBe(1)
  })

  test('refuses to write when the module graph is not auditable', () => {
    for (const name of ['graph-non-linked', 'graph-payload-invalid', 'graph-record-unaudited', 'graph-unparsable']) {
      const bytes = graphBytes(name)
      expect(() => sourceExecFeature.apply(bytes), name).toThrow('substate_unreplayable')
      expect(() => sourceExecFeature.replay_substates(bytes, sourceExecFeature.observe_substates(bytes)), name).toThrow('substate_unreplayable')
    }
  })

  test('windowed probing keeps the whole structure in one window even far from any tag', () => {
    // 把模块图推到离文件头 40MB 的地方，并在中间留一大段空白：graph 站点只有在记录表、可选记录链与 trailer 落在同一个窗里时才能判定。
    const graph = graphBytes('graph-one-record')
    const filler = Buffer.alloc(40_000_000)
    const bytes = Buffer.concat([filler, graph])
    const reader = { size: bytes.length, slice: (offset, length) => bytes.subarray(offset, offset + length) }
    const windows = sourceExecFeature.probe_windows(reader)
    const recordsStart = filler.length + graphExpected.cases['graph-one-record'].substates.find((site) => site.id === 'source-exec:bytecode:0').offset
    expect(windows.some(([start, end]) => start <= recordsStart && end >= bytes.length - 40)).toBe(true)

    const root = mkdtempSync(path.join(tmpdir(), 'unbun-source-exec-graph-'))
    try {
      const file = path.join(root, 'claude')
      writeFileSync(file, bytes)
      const probed = probeClaudeBinary(file, { features: [sourceExecFeature] }).features['source-exec']
      expect(probed.state).toBe('mixed')
      expect(probed.substates).toEqual(sourceExecFeature.observe_substates(bytes))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('windowed probe keeps bytecode substates without full-file fallback when graphBase precedes the window', () => {
    // 在记录表前插入 25KB 并同步增大 byte_count 与 modules_offset，使结构窗起点大于 0 且窗内 graphBase < 0、recordsStart >= 0（真实 Bun SEA 的常见布局）。
    const base = graphBytes('graph-clean')
    const trailer = base.lastIndexOf(Buffer.from('\n---- Bun! ----\n', 'latin1'))
    const header = trailer - 32
    const byteCount = Number(base.readBigUInt64LE(header))
    const modulesOffset = base.readUInt32LE(header + 8)
    const recordsOffset = header - byteCount + modulesOffset
    const pad = Buffer.alloc(25_000)
    const shifted = Buffer.concat([base.subarray(0, recordsOffset), pad, base.subarray(recordsOffset)])
    const shiftedHeader = header + pad.length
    shifted.writeBigUInt64LE(BigInt(byteCount + pad.length), shiftedHeader)
    shifted.writeUInt32LE(modulesOffset + pad.length, shiftedHeader + 8)

    const reads = []
    const openReader = () => ({
      size: shifted.length,
      slice: (offset, length) => {
        reads.push([offset, length])
        return shifted.subarray(offset, offset + length)
      },
      close: () => {},
    })
    const probed = probeClaudeBinary('virtual', { openReader, features: [sourceExecFeature] }).features['source-exec']
    // 只有 census 的单块（<32MB）触及整个文件；之后只读两个小窗，不再发生 getFullBytes 回退。
    expect(reads.filter(([offset, length]) => offset === 0 && length === shifted.length)).toHaveLength(1)
    expect(probed.state).toBe('clean')
    expect(probed.sites).toBe(4)
    expect(probed.substates).toEqual(sourceExecFeature.observe_substates(shifted))
  })

  test('fails closed on invalid linked payload without origins, originless bytecode record, and missing essential tags', () => {
    const trailerMarker = Buffer.from('\n---- Bun! ----\n', 'latin1')
    const recordsOffsetOf = (buf) => {
      const header = buf.lastIndexOf(trailerMarker) - 32
      return header - Number(buf.readBigUInt64LE(header)) + buf.readUInt32LE(header + 8)
    }

    const invalidPayload = Buffer.from(graphBytes('graph-payload-invalid'))
    const invalidRecs = recordsOffsetOf(invalidPayload)
    for (let i = 0; i < 3; i++) invalidPayload.writeUInt32LE(0, invalidRecs + i * 52 + 44)
    expect(sourceExecFeature.detect(invalidPayload)).toEqual({ state: 'unsupported', sites: 2, code: 'source_exec_bytecode_layout_unaudited' })
    expect(() => sourceExecFeature.apply(invalidPayload)).toThrow('substate_unreplayable')

    const originless = Buffer.from(graphBytes('graph-clean'))
    const originlessRecs = recordsOffsetOf(originless)
    originless.writeUInt32LE(0, originlessRecs + 44)
    expect(sourceExecFeature.detect(originless)).toEqual({ state: 'unsupported', sites: 2, code: 'source_exec_bytecode_record_unaudited' })

    const tagless = Buffer.from(graphBytes('graph-clean').toString('latin1').replaceAll('@bytecode', '@unknown!'), 'latin1')
    const before = Buffer.from(tagless)
    expect(sourceExecFeature.detect(tagless).code).toBe('source_exec_variant_unsupported')
    expect(() => sourceExecFeature.apply(tagless, { mutate: true })).toThrow('substate_unreplayable')
    expect(() => sourceExecFeature.reverse(tagless, { mutate: true })).toThrow('substate_unreplayable')
    expect(() => sourceExecFeature.replay_substates(tagless, sourceExecFeature.observe_substates(tagless), { mutate: true })).toThrow('substate_unreplayable')
    expect(tagless).toEqual(before)

    // Bun AOT（HAS_COMPILED_PROGRAM = bit 14）：即使所有记录 origin_length/bytecode_length 均为 0、仅留引擎区 tag，也必须 fail-closed 拒绝，不能误报 clean。
    const aot = Buffer.from(graphBytes('graph-clean'))
    const aotHeader = aot.lastIndexOf(trailerMarker) - 32
    const aotRecs = recordsOffsetOf(aot)
    for (let i = 0; i < 3; i++) {
      aot.writeUInt32LE(0, aotRecs + i * 52 + 28)
      aot.writeUInt32LE(0, aotRecs + i * 52 + 44)
    }
    aot.writeUInt32LE((aot.readUInt32LE(aotHeader + 28) & ~(1 << 13)) | (1 << 14), aotHeader + 28)
    expect(sourceExecFeature.detect(aot)).toEqual({ state: 'unsupported', sites: 2, code: 'source_exec_bytecode_layout_unaudited' })
    expect(() => sourceExecFeature.apply(aot)).toThrow('substate_unreplayable')
  })
})
