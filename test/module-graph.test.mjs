// test/module-graph.test.mjs — 长度敏感正确性 oracle：整块解析/自证，非只看头 magic。
import { test, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { defaultBinary, bufferReader } from '../lib/bun-binary.mjs'
import { parseModuleGraph } from '../lib/module-graph.mjs'
import { Parser } from 'acorn'

function syntheticGraph({ bunOff = 100, bunSize = 300, graphBase = 120, recordsStart = 240, nameStart = 130, contentStart = 180, nameLength = 17, contentLength = 18, trailerOffset = 350, nameOffset = null, contentOffset = null } = {}) {
  const size = 600
  const buf = Buffer.alloc(size)
  const magic = Buffer.from('\n---- Bun! ----\n')
  magic.copy(buf, trailerOffset)
  const os = trailerOffset - 32
  buf.writeBigUInt64LE(BigInt(os - graphBase), os)
  buf.writeUInt32LE(recordsStart - graphBase, os + 8)
  buf.writeUInt32LE(52, os + 12)
  buf.writeUInt32LE(0, os + 16)
  Buffer.from('/$bunfs/root/a.js').copy(buf, nameStart)
  Buffer.from('// @bun\nexport{};').copy(buf, contentStart)
  const rec = recordsStart
  buf.writeUInt32LE(nameOffset ?? nameStart - graphBase, rec)
  buf.writeUInt32LE(nameLength, rec + 4)
  buf.writeUInt32LE(contentOffset ?? contentStart - graphBase, rec + 8)
  buf.writeUInt32LE(contentLength, rec + 12)
  buf[rec + 49] = 1
  const reader = bufferReader(buf)
  reader.sections = { '.bun': { off: bunOff, size: bunSize } }
  return { reader, trailerOffset }
}

function parseSynthetic(opts) {
  const { reader } = syntheticGraph(opts)
  return parseModuleGraph('synthetic', reader)
}

test('rejects records arrays that extend beyond the offsets header', () => {
  expect(() => parseSynthetic({ recordsStart: 300 })).toThrow(/records array.*Offsets header|graph region/i)
})

test('rejects graph names and contents whose unsigned offsets point beyond the records array', () => {
  expect(() => parseSynthetic({ nameOffset: 0xfffffff0 })).toThrow(/name.*graph region|name.*records/i)
  expect(() => parseSynthetic({ contentOffset: 0xfffffff0 })).toThrow(/contents.*graph region|contents.*records/i)
})

test('rejects graph names and contents that cross into the records array', () => {
  expect(() => parseSynthetic({ nameStart: 230, nameLength: 17 })).toThrow(/name.*records/i)
  expect(() => parseSynthetic({ contentStart: 230, contentLength: 18 })).toThrow(/contents.*records/i)
})

test('rejects incomplete trailer delimiters even when bare magic is present', () => {
  const { reader, trailerOffset } = syntheticGraph()
  reader._buffer[trailerOffset + 15] = 0x58
  expect(() => parseModuleGraph('synthetic', reader)).toThrow(/trailer.*literal|delimiter/i)
})

test('walks backward from a later bare magic to the last structurally valid trailer', () => {
  const { reader, trailerOffset } = syntheticGraph()
  Buffer.from('---- Bun! ----').copy(reader._buffer, trailerOffset + 30)
  const parsed = parseModuleGraph('synthetic', reader)
  expect(parsed.trailerOffset).toBe(trailerOffset)
  expect(parsed.blobs.length).toBe(1)
})

function syntheticAotGraph({ corruptMagic = false, badHeaderSize = false } = {}) {
  const size = 2048
  const buf = Buffer.alloc(size)
  const bunOff = 100
  const graphBase = 128
  const imageOff = 16
  const imageAbs = graphBase + imageOff
  const imageLen = 512
  const textOff = 400
  const textBytes = Buffer.from('Claude-User (claude-code/2.9.9; +https://support.anthropic.com/)', 'latin1')
  Buffer.from(corruptMagic ? 'NOTBUNA1' : 'BUNAOT01', 'latin1').copy(buf, imageAbs)
  buf.writeBigUInt64LE(BigInt(badHeaderSize ? imageLen + 16 : imageLen), imageAbs + 32)
  buf.writeBigUInt64LE(BigInt(464), imageAbs + 40)
  buf.writeBigUInt64LE(BigInt(48), imageAbs + 48)
  buf.writeUInt32LE(5, imageAbs + 72)
  buf.writeUInt32LE(textOff, imageAbs + 112 + 13 * 8)
  buf.writeUInt32LE(textBytes.length, imageAbs + 112 + 13 * 8 + 4)
  textBytes.copy(buf, imageAbs + textOff)

  const nameStart = imageAbs + imageLen + 16
  const nameBytes = Buffer.from('/$bunfs/root/cli', 'latin1')
  nameBytes.copy(buf, nameStart)
  const spStart = nameStart + 32
  const spBytes = Buffer.from('/$bunfs/root/src/cli.js', 'latin1')
  spBytes.copy(buf, spStart)

  const recordsStart = spStart + 48
  buf.writeUInt32LE(nameStart - graphBase, recordsStart)
  buf.writeUInt32LE(nameBytes.length, recordsStart + 4)
  buf.writeUInt32LE(imageOff + imageLen, recordsStart + 8)
  buf.writeUInt32LE(0, recordsStart + 12)
  buf[recordsStart + 49] = 1

  const optStart = recordsStart + 52
  buf.writeUInt32LE(imageOff, optStart)
  buf.writeUInt32LE(imageLen, optStart + 4)
  buf.writeUInt32LE(1, optStart + 8)
  buf.writeUInt32LE(0, optStart + 12)
  buf.writeUInt32LE(0, optStart + 16)
  buf.writeUInt32LE(2, optStart + 20)
  buf.writeUInt32LE(spStart - graphBase, optStart + 24)
  buf.writeUInt32LE(spBytes.length, optStart + 28)

  const os = optStart + 32
  const trailerOffset = os + 32
  buf.writeBigUInt64LE(BigInt(os - graphBase), os)
  buf.writeUInt32LE(recordsStart - graphBase, os + 8)
  buf.writeUInt32LE(52, os + 12)
  buf.writeUInt32LE(0, os + 16)
  buf.writeUInt32LE(1 << 14, os + 28)
  Buffer.from('\n---- Bun! ----\n', 'latin1').copy(buf, trailerOffset)

  const reader = bufferReader(buf)
  reader.sections = { '.bun': { off: bunOff, size: trailerOffset + 16 - bunOff } }
  return { reader, imageAbs, imageLen, textOff, textLen: textBytes.length }
}

test('parses HAS_COMPILED_PROGRAM (BUNAOT01) metadata and rejects corrupt headers', () => {
  const { reader, imageAbs, imageLen, textOff, textLen } = syntheticAotGraph()
  const parsed = parseModuleGraph('synthetic-aot', reader)
  expect(parsed.compiledProgram).toEqual({
    offset: imageAbs,
    length: imageLen,
    formatVersion: 5,
    codeOffset: 464,
    codeSize: 48,
    flags: 0,
    textSection: { offset: imageAbs + textOff, length: textLen },
    entryPoints: [{ fileIndex: 0, moduleId: 2, sourcePath: '/$bunfs/root/src/cli.js' }],
  })
  expect(parsed.blobs[0].length).toBe(0)
  expect(() => parseModuleGraph('bad-magic', syntheticAotGraph({ corruptMagic: true }).reader)).toThrow(/BUNAOT01/)
  expect(() => parseModuleGraph('bad-size', syntheticAotGraph({ badHeaderSize: true }).reader)).toThrow(/header size/)
})

test('parses module graph; blobs validate by FULL-slice parse (length-sensitive)', () => {
  const bin = defaultBinary()
  const buf = readFileSync(bin) // 独立 oracle：全读整块自行切片校验（P4 后 readBinary 不再全读，测试侧自读）
  const { blobs, compiledProgram } = parseModuleGraph(bin)
  expect(blobs.length).toBeGreaterThan(2)
  const slice = (b) => buf.subarray(b.offset, b.offset + b.length)
  // 整块必须 acorn 可解析。截断→SyntaxError；超长→尾部混入下一 blob 字节→SyntaxError。
  // 这同时验 offset 与 length（B1 修复：绝不能只看 subarray(0,64)）。
  //
  // 入口靠 module-graph 的**权威 isEntry**（entry_point_id）指认，不靠嗅 `@bun-cjs`：后者只在单体形态出现，claude 2.1.247 起入口是 ESM shim、根本没有这个 banner，按它找会得到 undefined。
  // sourceType 也要自适应 —— 单体 bundle 是 CJS（script），代码分割入口与 chunk 都是 ESM。
  const parseAny = (src) => {
    try {
      return Parser.parse(src, { ecmaVersion: 'latest', sourceType: 'script' })
    } catch {
      return Parser.parse(src, { ecmaVersion: 'latest', sourceType: 'module' })
    }
  }
  const app = blobs.find((b) => b.isEntry)
  expect(app).toBeTruthy()
  if (compiledProgram && app.length === 0) {
    // Bun AOT（2.1.339+）不再内嵌 JS 源码，校验 BUNAOT01 镜像魔数与段边界。
    expect(buf.subarray(compiledProgram.offset, compiledProgram.offset + 8).toString('latin1')).toBe('BUNAOT01')
    expect(compiledProgram.codeOffset + compiledProgram.codeSize).toBeLessThanOrEqual(compiledProgram.length)
    expect(compiledProgram.entryPoints.length).toBeGreaterThan(0)
  } else {
    const appSrc = slice(app).toString('utf8')
    expect(() => parseAny(appSrc)).not.toThrow() // 长度对才解析成功
    // 单体形态才收在外层 wrapper 闭合 `})`；代码分割入口是普通 ESM，没有这层 wrapper。
    if (appSrc.slice(0, 64).includes('@bun-cjs')) {
      expect(appSrc.trimEnd().endsWith('})')).toBe(true)
    }
    // 非入口 JS blob 同样逐块验：代码分割形态下应用源码全在这里，它们的 offset/length 一样要钉死。
    // 抽样跨区间若干块（全量解析 31MB 太慢），单体形态下这批可能为空，故只在非空时断言。
    const JS_LOADERS = ['js', 'jsx', 'ts', 'tsx']
    const chunks = blobs.filter((b) => !b.isEntry && JS_LOADERS.includes(b.loader))
    for (const i of [0, chunks.length >> 1, chunks.length - 1]) {
      if (i < 0 || i >= chunks.length) continue
      expect(() => parseAny(slice(chunks[i]).toString('utf8'))).not.toThrow()
    }
  }
  // .node ELF blob：用 ELF 自证大小验 length —— section 表尾必须 ≤ 本 blob 长度且贴合
  const natives = blobs.filter((b) => slice(b).subarray(0, 4).toString('latin1') === '\x7fELF')
  expect(natives.length).toBeGreaterThanOrEqual(2)
  for (const n of natives) {
    const s = slice(n)
    const shoff = Number(s.readBigUInt64LE(0x28))
    const shentsize = s.readUInt16LE(0x3a)
    const shnum = s.readUInt16LE(0x3c)
    expect(shoff + shentsize * shnum).toBeLessThanOrEqual(n.length)          // length 不足→越界；length 大幅超→松（配相邻连续性）
  }
  // 相邻 blob 边界连续性（无缝隙/无重叠）——进一步锁死 length
  const sorted = [...blobs].sort((a, b) => a.offset - b.offset)
  for (let i = 1; i < sorted.length; i++) {
    expect(sorted[i].offset).toBeGreaterThanOrEqual(sorted[i - 1].offset + sorted[i - 1].length)
  }
}, 15_000) // 全读约 290MB binary 并用 Acorn 解析约 23MB app；默认 5s 会把正常 I/O 波动误报为正确性失败。
