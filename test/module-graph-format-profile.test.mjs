// test/module-graph-format-profile.test.mjs — 模块图自证的**按容器格式**取值。
//
// spec §2.4 / §2.5 的实测事实：Bun 内嵌资源的两处特征随**目标平台**分化，不随构建主机、也不是版本漂移。
//
//   容器格式   bunfs 前缀        napi blob 头
//   elf        /$bunfs/          \x7fELF
//   pe         B:/~BUN/          MZ                （真实 claude.exe 2.1.233 实测）
//   macho      /$bunfs/          \xcf\xfa\xed\xfe  （推断，无真实样本——见 roadmap macho-napi-head-evidence）
//
// 取**严格**映射而非三格式并集：docs/bun-sfx-format.md 已立的规矩是「显式拒绝而非放宽到模糊扫描」。
// 并集会让 PE 产物里冒出 ELF 前缀时静默通过，丢掉一次真实的格式漂移信号。下面每条都配反向用例。
import { test, expect, describe } from 'bun:test'
import { bufferReader } from '../lib/bun-binary.mjs'
import { parseModuleGraph } from '../lib/module-graph.mjs'

const JS_BODY = '// @bun\nexport{};'
const PE_NATIVE_HEAD = 'MZ\x90\x00\x03\x00\x00\x00'
const ELF_NATIVE_HEAD = '\x7fELF\x02\x01\x01\x00'
const MACHO_NATIVE_HEAD = '\xcf\xfa\xed\xfe\x0c\x00\x00\x01'

// 两条记录的合成模块图：#0 是入口（JS），#1 是非入口（loader 可指定）。
// 必须两条——入口 blob 无论 loader 字节如何都强制走 JS 头检查，单条记录测不到 napi 分支。
function syntheticGraph({
  format = 'elf',
  entryName = '/$bunfs/root/a.js',
  assetName = '/$bunfs/root/x.node',
  assetLoader = 9, // napi
  assetBody = ELF_NATIVE_HEAD,
  entryBody = JS_BODY,
} = {}) {
  const size = 1200
  const buf = Buffer.alloc(size)

  const bunOff = 100
  const trailerOffset = 900
  const graphBase = 120
  const recordsStart = 700
  const recordCount = 2

  Buffer.from('\n---- Bun! ----\n', 'latin1').copy(buf, trailerOffset)

  const os = trailerOffset - 32
  buf.writeBigUInt64LE(BigInt(os - graphBase), os)
  buf.writeUInt32LE(recordsStart - graphBase, os + 8)
  buf.writeUInt32LE(52 * recordCount, os + 12)
  buf.writeUInt32LE(0, os + 16) // entry_point_id = 0

  const place = (text, at) => {
    const bytes = Buffer.from(text, 'latin1')
    bytes.copy(buf, at)
    return { off: at, len: bytes.length }
  }
  const n0 = place(entryName, 130)
  const c0 = place(entryBody, 200)
  const n1 = place(assetName, 300)
  const c1 = place(assetBody, 400)

  const writeRecord = (index, name, content, loader) => {
    const rec = recordsStart + index * 52
    buf.writeUInt32LE(name.off - graphBase, rec)
    buf.writeUInt32LE(name.len, rec + 4)
    buf.writeUInt32LE(content.off - graphBase, rec + 8)
    buf.writeUInt32LE(content.len, rec + 12)
    buf[rec + 49] = loader
  }
  writeRecord(0, n0, c0, 1) // js
  writeRecord(1, n1, c1, assetLoader)

  const reader = bufferReader(buf)
  // Mach-O 的载荷 section 叫 `__BUN,__bun`，不是顶层 `.bun`——所以 module-graph 必须经 container 的
  // roles.bun 取窗口，不能写死 sections['.bun']。format 为 null 时模拟「无 container 的老调用方」。
  const bunSection = { off: bunOff, size: 850 }
  const bunName = format === 'macho' ? '__BUN,__bun' : '.bun'
  reader.sections = { [bunName]: bunSection }
  if (format !== null) {
    reader.container = { format, bunName, roles: { bun: bunSection, engine: [] } }
  }
  return reader
}

function parse(opts) {
  return parseModuleGraph('synthetic', syntheticGraph(opts))
}

describe('bunfs prefix is taken per container format', () => {
  test('elf accepts /$bunfs/ and rejects the windows prefix', () => {
    expect(parse({ format: 'elf' }).blobs).toHaveLength(2)
    expect(() => parse({ format: 'elf', entryName: 'B:/~BUN/root/a.js' })).toThrow(/bunfs|prefix|\$bunfs/i)
  })

  // 用户实际的 claude.exe 走的就是这条：入口名是 B:/~BUN/root/cli。
  test('pe accepts B:/~BUN/ and rejects the posix prefix', () => {
    const blobs = parse({
      format: 'pe',
      entryName: 'B:/~BUN/root/a.js',
      assetName: 'B:/~BUN/root/x.node',
      assetBody: PE_NATIVE_HEAD,
    }).blobs
    expect(blobs).toHaveLength(2)
    expect(blobs[0].name).toBe('B:/~BUN/root/a.js')
    // 严格：PE 容器里出现 posix 前缀必须打红，不能靠并集放过去
    expect(() => parse({ format: 'pe', assetBody: PE_NATIVE_HEAD })).toThrow(/bunfs|prefix|\$bunfs/i)
  })

  test('macho uses the posix prefix, same as elf', () => {
    expect(parse({ format: 'macho', assetBody: MACHO_NATIVE_HEAD }).blobs).toHaveLength(2)
    expect(() => parse({ format: 'macho', entryName: 'B:/~BUN/root/a.js', assetBody: MACHO_NATIVE_HEAD }))
      .toThrow(/bunfs|prefix|\$bunfs/i)
  })
})

describe('napi blob head is taken per container format', () => {
  test('elf requires an ELF head', () => {
    expect(parse({ format: 'elf', assetBody: ELF_NATIVE_HEAD }).blobs).toHaveLength(2)
    expect(() => parse({ format: 'elf', assetBody: PE_NATIVE_HEAD })).toThrow(/napi/i)
  })

  // 真实 claude.exe 的 image-processor.node / audio-capture.node 头就是 MZ（PE DLL），不是 ELF。
  test('pe requires an MZ head', () => {
    const peOpts = { format: 'pe', entryName: 'B:/~BUN/root/a.js', assetName: 'B:/~BUN/root/x.node' }
    expect(parse({ ...peOpts, assetBody: PE_NATIVE_HEAD }).blobs).toHaveLength(2)
    expect(() => parse({ ...peOpts, assetBody: ELF_NATIVE_HEAD })).toThrow(/napi/i)
  })

  test('macho requires a mach-o head', () => {
    expect(parse({ format: 'macho', assetBody: MACHO_NATIVE_HEAD }).blobs).toHaveLength(2)
    expect(() => parse({ format: 'macho', assetBody: ELF_NATIVE_HEAD })).toThrow(/napi/i)
  })

  test('non-napi loaders still skip the head sniff in every format', () => {
    // loader 5 = file：内容任意（mermaid、chart.umd.min.js 之类），头字节不该被 sniff
    expect(parse({ format: 'pe', entryName: 'B:/~BUN/root/a.js', assetName: 'B:/~BUN/root/m.min.js', assetLoader: 5, assetBody: '/*! legal banner */' }).blobs).toHaveLength(2)
  })
})

describe('backward compatibility', () => {
  // test/module-graph.test.mjs 手工构造 reader.sections 且不设 reader.container；
  // 缺省必须回落 elf，否则既有测试全线崩。
  test('defaults to elf when the reader carries no container', () => {
    expect(parse({ format: null }).blobs).toHaveLength(2)
  })
})
