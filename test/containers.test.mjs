// test/containers.test.mjs — 容器层（ELF / PE32+ / Mach-O）解析与角色映射。
//
// 分层判据（spec §3.1）：容器层只回答「这个文件里的具名字节区间在哪」，**不认识 Bun 格式**——不认
// trailer、不认 Offsets、不认 blob。所以这里全部用内存态合成容器（test/fixtures/containers.mjs），
// 每条不变量配一个「只改一个字段」的定向 mutation 打红（正样本对照，防同源绿）。
//
// 事实基线来自 spec §2 的只读实测：真实 claude.exe 2.1.233（PE32+，12 sections，两个同名 `__DATA,_`）
// 与 Bun 1.3.14 从 Linux 交叉编译的四目标产物。
import { test, expect, describe } from 'bun:test'
import { bufferReader } from '../lib/io/raw-reader.mjs'
import { readContainer, SUPPORTED_FORMATS } from '../lib/containers/index.mjs'
import { peWithSections, coffStringTable, machoWithSegments, machoCommand } from './fixtures/containers.mjs'

function read(buf) {
  const reader = bufferReader(buf)
  readContainer(reader, 'in-memory')
  return reader
}

// 一个结构完好的 PE32+：.text / .rdata 组成 engine，.bun 是载荷。
function goodPe(overrides = {}) {
  return peWithSections({
    sections: [
      { name: '.text', rawPtr: 1024, rawSize: 512, virtualSize: 500, virtualAddress: 4096 },
      { name: '.rdata', rawPtr: 1536, rawSize: 256, virtualSize: 250, virtualAddress: 8192 },
      // .bun：rawSize 按 FileAlignment 填零对齐到 512，VirtualSize 182 才是真载荷长度（spec §2.2）
      { name: '.bun', rawPtr: 1792, rawSize: 512, virtualSize: 182, virtualAddress: 12288 },
    ],
    ...overrides,
  })
}

function goodMacho(overrides = {}) {
  return machoWithSegments({
    segments: [
      {
        name: '__TEXT',
        fileoff: 0,
        filesize: 4096,
        sections: [
          { name: '__text', offset: 1024, size: 512 },
          { name: '__cstring', offset: 1536, size: 256 },
          { name: '__const', offset: 1792, size: 128 },
        ],
      },
      { name: '__BUN', fileoff: 4096, filesize: 4096, sections: [{ name: '__bun', offset: 4096, size: 183 }] },
    ],
    ...overrides,
  })
}

describe('dispatch', () => {
  test('exposes exactly the three supported formats', () => {
    expect([...SUPPORTED_FORMATS].sort()).toEqual(['elf', 'macho', 'pe'])
  })

  // 用户实际撞到的错：readBinary 对 PE 报 "not an ELF file"。分派后未知格式必须报**实际 magic**，
  // 而不是拿 ELF 的名义拒绝一切非 ELF 输入。
  test('unknown magic names the actual bytes and the supported formats', () => {
    const buf = Buffer.from('this is not any container at all, just plain text')
    expect(() => read(buf)).toThrow(/unrecognized container format/i)
    expect(() => read(buf)).toThrow(/74686973/) // 实际 magic 的十六进制
  })

  test('rejects a file too short to hold any magic', () => {
    expect(() => read(Buffer.from([0x4d]))).toThrow(/unrecognized container format|too short/i)
  })
})

describe('pe32+', () => {
  test('parses sections and maps bun/engine roles', () => {
    const r = read(goodPe())
    expect(r.container.format).toBe('pe')
    expect(r.sections['.bun']).toBeDefined()
    expect(r.container.roles.bun.off).toBe(1792)
    // engine = .text + .rdata（**不是** ELF 的 .rodata）
    expect(r.container.roles.engine.map((s) => s.name).sort()).toEqual(['.rdata', '.text'])
  })

  // spec §2.2：SizeOfRawData 含 FileAlignment 零填充，VirtualSize 才是真载荷长度。
  // 真实 claude.exe 与 tiny 产物上 trailer 都精确结束于 rawPtr + VirtualSize。
  test('clamps the bun window to VirtualSize, not SizeOfRawData', () => {
    const r = read(goodPe())
    expect(r.container.roles.bun.size).toBe(182)
    expect(r.sections['.bun'].rawSize).toBe(512) // 原生元数据仍完整透出（richest-context）
    expect(r.sections['.bun'].virtualSize).toBe(182)
  })

  // 相反情形：.data 这类 BSS 式 section 的 VirtualSize > SizeOfRawData，文件里并没有那么多字节。
  test('clamps to SizeOfRawData when VirtualSize is larger (bss-style section)', () => {
    const buf = peWithSections({
      sections: [{ name: '.data', rawPtr: 1024, rawSize: 128, virtualSize: 2_270_072, virtualAddress: 4096 }],
    })
    const r = read(buf)
    expect(r.sections['.data'].size).toBe(128)
  })

  test('falls back to SizeOfRawData when VirtualSize is zero', () => {
    const buf = peWithSections({
      sections: [{ name: '.bun', rawPtr: 1024, rawSize: 256, virtualSize: 0, virtualAddress: 4096 }],
    })
    expect(read(buf).container.roles.bun.size).toBe(256)
  })

  // spec §2.3：真实 claude.exe 的第 7、8 个 section 都叫 `__DATA,_`（8 字节截断撞名）。
  // 纯 map 会静默丢一个 —— 与 uniqueAssetName 当年那条「绝不静默覆盖」同类。
  test('keeps every entry when two sections share a truncated name', () => {
    const buf = peWithSections({
      sections: [
        { name: '__DATA,__objc_a', rawPtr: 1024, rawSize: 64, virtualAddress: 4096 },
        { name: '__DATA,__objc_b', rawPtr: 1088, rawSize: 64, virtualAddress: 8192 },
        { name: '.bun', rawPtr: 1152, rawSize: 64, virtualSize: 32, virtualAddress: 12288 },
      ],
    })
    const r = read(buf)
    const collided = r.sectionList.filter((s) => s.name === '__DATA,_')
    expect(collided).toHaveLength(2) // 两条都在，不丢
    expect(collided[0].off).toBe(1024)
    expect(collided[1].off).toBe(1088)
    expect(r.sections['__DATA,_'].off).toBe(1024) // map 保留首次命中
  })

  test('resolves /nnn long names through the COFF string table', () => {
    const { table, offsets } = coffStringTable(['.a_very_long_section_name'])
    const buf = peWithSections({
      sections: [
        { name: offsets['.a_very_long_section_name'], rawPtr: 2048, rawSize: 64, virtualAddress: 4096 },
        { name: '.bun', rawPtr: 2112, rawSize: 64, virtualSize: 32, virtualAddress: 8192 },
      ],
      pointerToSymbolTable: 4096,
      numberOfSymbols: 0,
      stringTable: table,
    })
    expect(read(buf).sections['.a_very_long_section_name']).toBeDefined()
  })

  test('keeps a /nnn name verbatim when there is no string table', () => {
    const buf = peWithSections({
      sections: [{ name: '/4', rawPtr: 1024, rawSize: 64, virtualAddress: 4096 }],
      pointerToSymbolTable: 0,
    })
    expect(read(buf).sections['/4']).toBeDefined()
  })

  describe('fail-loud guards', () => {
    test('bad PE signature', () => {
      expect(() => read(goodPe({ signature: 'PX\0\0' }))).toThrow(/PE signature/i)
    })

    // totalSize 钉死文件大小，否则构造器会把 buffer 撑大到容纳畸形字段，「越界」就不越界了
    test('e_lfanew out of bounds', () => {
      expect(() => read(goodPe({ lfanew: 9_000_000, totalSize: 4096 }))).toThrow(/out of bounds|truncated/i)
    })

    test('section table out of bounds', () => {
      expect(() => read(goodPe({ numberOfSections: 4000, totalSize: 4096 }))).toThrow(/section table.*out of bounds/i)
    })

    test('section payload out of bounds', () => {
      const buf = peWithSections({
        sections: [{ name: '.bun', rawPtr: 900_000, rawSize: 4096, virtualAddress: 4096 }],
        totalSize: 4096,
      })
      expect(() => read(buf)).toThrow(/payload.*out of bounds/i)
    })

    test('zero sections', () => {
      expect(() => read(peWithSections({ sections: [] }))).toThrow(/no sections/i)
    })
  })
})

describe('mach-o 64', () => {
  test('parses segments and sections, mapping bun/engine roles', () => {
    const r = read(goodMacho())
    expect(r.container.format).toBe('macho')
    // 名字是 `__SEG,__sect` 复合键（Mach-O 的 section 名只有配上 segment 才唯一）
    expect(r.sections['__BUN,__bun']).toBeDefined()
    expect(r.container.roles.bun.off).toBe(4096)
    expect(r.container.roles.bun.size).toBe(183)
    expect(r.container.roles.engine.map((s) => s.name).sort())
      .toEqual(['__TEXT,__const', '__TEXT,__cstring', '__TEXT,__text'])
  })

  test('exposes the owning segment on each section', () => {
    expect(read(goodMacho()).sections['__BUN,__bun'].segment).toBe('__BUN')
  })

  test('accepts big-endian mach-o', () => {
    const r = read(goodMacho({ magic: 0xfeedfacf, bigEndian: true }))
    expect(r.container.format).toBe('macho')
    expect(r.container.roles.bun.size).toBe(183)
  })

  // __bss / __common 是零填充：size 非零但文件里没有对应字节，offset 为 0。
  // 不标出来，下游会把它们当成文件区间去 slice。
  test('marks zerofill sections so they are not treated as file ranges', () => {
    const buf = machoWithSegments({
      segments: [
        {
          name: '__DATA',
          fileoff: 0,
          filesize: 4096,
          sections: [
            { name: '__data', offset: 1024, size: 64 },
            { name: '__bss', offset: 0, size: 913_560, flags: 0x1 }, // S_ZEROFILL
          ],
        },
        { name: '__BUN', fileoff: 4096, filesize: 512, sections: [{ name: '__bun', offset: 2048, size: 32 }] },
      ],
    })
    const r = read(buf)
    expect(r.sections['__DATA,__bss'].zerofill).toBe(true)
    expect(r.sections['__DATA,__data'].zerofill).toBe(false)
    // 零填充 section 不参与文件区间越界判定，否则这个合法文件会被误拒
    expect(r.container.roles.bun.off).toBe(2048)
  })

  describe('fail-loud guards', () => {
    test('ncmds does not consume sizeofcmds', () => {
      expect(() => read(goodMacho({ ncmds: 1 }))).toThrow(/ncmds|sizeofcmds/i)
    })

    test('load command region exceeds the file', () => {
      expect(() => read(goodMacho({ sizeofcmds: 9_000_000 }))).toThrow(/load command.*(exceed|out of bounds)/i)
    })

    test('invalid cmdsize', () => {
      const buf = goodMacho({ extraCommands: [machoCommand(0x1d, 5)] })
      expect(() => read(buf)).toThrow(/cmdsize/i)
    })

    test('section payload out of bounds', () => {
      const buf = machoWithSegments({
        segments: [{ name: '__BUN', fileoff: 0, filesize: 64, sections: [{ name: '__bun', offset: 900_000, size: 64 }] }],
        totalSize: 4096,
      })
      expect(() => read(buf)).toThrow(/payload.*out of bounds/i)
    })

    // spec §3.6：fat/universal 与 32 位都显式拒绝，且提示可操作。隐式选架构是猜测，且无真实样本可验。
    test('fat/universal binary is rejected with an actionable hint', () => {
      const buf = Buffer.alloc(64)
      buf.writeUInt32BE(0xcafebabe, 0)
      expect(() => read(buf)).toThrow(/fat|universal/i)
      expect(() => read(buf)).toThrow(/lipo/i)
    })

    test('32-bit mach-o is rejected explicitly', () => {
      const buf = Buffer.alloc(64)
      buf.writeUInt32LE(0xfeedface, 0)
      expect(() => read(buf)).toThrow(/32-bit|not 64/i)
    })
  })
})

describe('elf regression', () => {
  // ELF 路径必须继续填 reader.elf（既有 test/bun-binary.test.mjs 断言 shoff/shentsize/shnum），
  // 并且新增的 container/sectionList 也要一并填上。
  test('still fills reader.elf alongside the new container fields', () => {
    const buf = Buffer.alloc(300, 0)
    buf[0] = 0x7f; buf[1] = 0x45; buf[2] = 0x4c; buf[3] = 0x46; buf[4] = 2
    buf.writeBigUInt64LE(64n, 0x28)
    buf.writeUInt16LE(64, 0x3a)
    buf.writeUInt16LE(2, 0x3c)
    buf.writeUInt16LE(0, 0x3e)
    // section[0] = .shstrtab（名字表自身），名字区放在 200
    buf.writeUInt32LE(1, 64)
    buf.writeBigUInt64LE(200n, 64 + 0x18)
    buf.writeBigUInt64LE(16n, 64 + 0x20)
    // section[1] = .bun
    buf.writeUInt32LE(11, 128)
    buf.writeBigUInt64LE(256n, 128 + 0x18)
    buf.writeBigUInt64LE(8n, 128 + 0x20)
    buf.write('\0.shstrtab\0.bun\0', 200, 'latin1')

    const r = read(buf)
    expect(r.container.format).toBe('elf')
    expect(r.elf).toEqual({ shoff: 64, shentsize: 64, shnum: 2 })
    expect(r.sections['.bun']).toEqual(expect.objectContaining({ off: 256, size: 8 }))
    expect(r.container.roles.bun.off).toBe(256)
    expect(r.sectionList).toHaveLength(2)
  })
})
