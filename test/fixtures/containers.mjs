// test/fixtures/containers.mjs — 内存态合成 PE32+ / Mach-O 容器构造器。
//
// 与 test/bun-binary.test.mjs 里的 `elfWithSections()` 同一路数：**在内存里现造**结构可控的容器
// buffer，而不是往库里塞二进制 fixture。好处是每条不变量都能配一个「只改一个字段」的定向 mutation
// （正样本对照：先证明测试能打红，再信它的绿），且零仓库体积。
//
// 这里只造**容器外壳**——section 表、段头、名字。壳里装什么由调用方给（payload），容器层本来就不该
// 认识 Bun 格式（spec §3.1）。需要真 `.bun` 载荷做端到端集成的，用 test/fixtures/bun-payloads/ 下
// 那几百字节的真实交叉编译切片。

const PE_DOS_SIZE = 64
const PE_COFF_HEADER_SIZE = 20
const PE_OPT_SIZE = 240 // PE32+ 常见值；真实 claude.exe 实测即 240
const PE_SECTION_ENTRY = 40
const MACHO_HEADER_SIZE = 32
const MACHO_SEGMENT_CMD_SIZE = 72
const MACHO_SECTION_SIZE = 80

// ── PE32+ ────────────────────────────────────────────────────────────────────
//
// peWithSections({ sections, ... }) → Buffer
//
// sections: [{ name, virtualSize, rawSize, rawPtr, virtualAddress, characteristics, body }]
//   name 超过 8 字节会被截断（**这是真实行为**：真实 claude.exe 里两个 section 都叫 `__DATA,_`，
//   正是 8 字节截断撞名；见 spec §2.3）。body 给了就写进 rawPtr 处。
//   virtualSize 省略 → 等于 rawSize；显式给 0 → 落 0（用于验证「VirtualSize=0 时回落 SizeOfRawData」）。
export function peWithSections({
  sections = [],
  lfanew = PE_DOS_SIZE,
  signature = 'PE\0\0',
  machine = 0x8664,
  optMagic = 0x20b,
  optSize = PE_OPT_SIZE,
  numberOfSections = null,
  pointerToSymbolTable = 0,
  numberOfSymbols = 0,
  stringTable = null,
  totalSize = null,
} = {}) {
  const sectionTableOff = lfanew + 4 + 20 + optSize
  const declaredCount = numberOfSections ?? sections.length
  const tableEnd = sectionTableOff + declaredCount * PE_SECTION_ENTRY

  let end = tableEnd
  for (const s of sections) {
    if (s.body) end = Math.max(end, (s.rawPtr ?? 0) + s.body.length)
    else end = Math.max(end, (s.rawPtr ?? 0) + (s.rawSize ?? 0))
  }
  if (stringTable) end = Math.max(end, pointerToSymbolTable + numberOfSymbols * 18 + stringTable.length)
  const buf = Buffer.alloc(totalSize ?? end)

  // 越界写入静默跳过：本构造器要能造出「字段指向文件外」的畸形容器（配 totalSize 钉死文件大小），
  // 若照写会在**构造 fixture 时**就 RangeError，测不到被测代码的守卫。
  const fits = (off, len) => off >= 0 && off + len <= buf.length

  buf.write('MZ', 0, 'latin1')
  buf.writeUInt32LE(lfanew, 0x3c)
  if (fits(lfanew, 4)) buf.write(signature, lfanew, 'latin1')

  const coff = lfanew + 4
  if (fits(coff, PE_COFF_HEADER_SIZE)) {
    buf.writeUInt16LE(machine, coff)
    buf.writeUInt16LE(declaredCount, coff + 2)
    buf.writeUInt32LE(pointerToSymbolTable, coff + 8)
    buf.writeUInt32LE(numberOfSymbols, coff + 12)
    buf.writeUInt16LE(optSize, coff + 16)
    if (optSize > 0 && fits(coff + 20, 2)) buf.writeUInt16LE(optMagic, coff + 20)
  }

  sections.forEach((s, i) => {
    const e = sectionTableOff + i * PE_SECTION_ENTRY
    if (!fits(e, PE_SECTION_ENTRY)) return
    // 名字按 8 字节截断（真实 PE 行为，撞名由此产生）
    buf.write(String(s.name).slice(0, 8).padEnd(8, '\0'), e, 8, 'latin1')
    buf.writeUInt32LE(s.virtualSize ?? s.rawSize ?? 0, e + 8)
    buf.writeUInt32LE(s.virtualAddress ?? 0, e + 12)
    buf.writeUInt32LE(s.rawSize ?? 0, e + 16)
    buf.writeUInt32LE(s.rawPtr ?? 0, e + 20)
    buf.writeUInt32LE(s.characteristics ?? 0x40000040, e + 36)
    if (s.body && fits(s.rawPtr ?? 0, s.body.length)) s.body.copy(buf, s.rawPtr ?? 0)
  })

  if (stringTable && fits(pointerToSymbolTable + numberOfSymbols * 18, stringTable.length)) {
    stringTable.copy(buf, pointerToSymbolTable + numberOfSymbols * 18)
  }
  return buf
}

// COFF 字符串表：4 字节长度头 + 一串 NUL 结尾名字。返回 { table, offsets }，offsets[name] 是可写进
// section 名字段的 `/nnn` 形式（PE 长名机制）。
export function coffStringTable(names) {
  const parts = []
  const offsets = {}
  let cursor = 4
  for (const name of names) {
    offsets[name] = `/${cursor}`
    const bytes = Buffer.from(`${name}\0`, 'latin1')
    parts.push(bytes)
    cursor += bytes.length
  }
  const body = Buffer.concat(parts)
  const table = Buffer.alloc(4 + body.length)
  table.writeUInt32LE(table.length, 0)
  body.copy(table, 4)
  return { table, offsets }
}

// ── Mach-O 64 ────────────────────────────────────────────────────────────────
//
// machoWithSegments({ segments, ... }) → Buffer
//
// segments: [{ name, fileoff, filesize, sections: [{ name, offset, size, flags }] }]
//   section 的 segment 名自动取所属 segment 名（真实 Mach-O 里两者都存，且一致）。
export function machoWithSegments({
  segments = [],
  magic = 0xfeedfacf,
  bigEndian = false,
  cputype = 0x0100000c,
  filetype = 2,
  ncmds = null,
  sizeofcmds = null,
  extraCommands = [],
  totalSize = null,
} = {}) {
  const cmds = []
  for (const seg of segments) {
    const nsects = seg.sections?.length ?? 0
    const cmdsize = MACHO_SEGMENT_CMD_SIZE + nsects * MACHO_SECTION_SIZE
    const cmd = Buffer.alloc(cmdsize)
    writeU32(cmd, 0, 0x19, bigEndian) // LC_SEGMENT_64
    writeU32(cmd, 4, cmdsize, bigEndian)
    cmd.write(String(seg.name).slice(0, 16).padEnd(16, '\0'), 8, 16, 'latin1')
    writeU64(cmd, 40, seg.fileoff ?? 0, bigEndian)
    writeU64(cmd, 48, seg.filesize ?? 0, bigEndian)
    writeU32(cmd, 64, nsects, bigEndian)
    ;(seg.sections ?? []).forEach((s, i) => {
      const sr = MACHO_SEGMENT_CMD_SIZE + i * MACHO_SECTION_SIZE
      cmd.write(String(s.name).slice(0, 16).padEnd(16, '\0'), sr, 16, 'latin1')
      cmd.write(String(seg.name).slice(0, 16).padEnd(16, '\0'), sr + 16, 16, 'latin1')
      writeU64(cmd, sr + 40, s.size ?? 0, bigEndian)
      writeU32(cmd, sr + 48, s.offset ?? 0, bigEndian)
      writeU32(cmd, sr + 64, s.flags ?? 0, bigEndian)
    })
    cmds.push(cmd)
  }
  for (const extra of extraCommands) cmds.push(extra)

  const commandBytes = Buffer.concat(cmds)
  const declaredNcmds = ncmds ?? cmds.length
  const declaredSizeofcmds = sizeofcmds ?? commandBytes.length

  let end = MACHO_HEADER_SIZE + commandBytes.length
  for (const seg of segments) {
    for (const s of seg.sections ?? []) {
      if (s.body) end = Math.max(end, (s.offset ?? 0) + s.body.length)
      else if (!(s.flags & 0x1)) end = Math.max(end, (s.offset ?? 0) + (s.size ?? 0))
    }
  }
  const buf = Buffer.alloc(totalSize ?? end)

  writeU32(buf, 0, magic, bigEndian)
  writeU32(buf, 4, cputype, bigEndian)
  writeU32(buf, 12, filetype, bigEndian)
  writeU32(buf, 16, declaredNcmds, bigEndian)
  writeU32(buf, 20, declaredSizeofcmds, bigEndian)
  commandBytes.copy(buf, MACHO_HEADER_SIZE)

  for (const seg of segments) {
    for (const s of seg.sections ?? []) {
      if (s.body) s.body.copy(buf, s.offset ?? 0)
    }
  }
  return buf
}

// 任意 load command（用于造 LC_CODE_SIGNATURE、坏 cmdsize 等）。
export function machoCommand(cmd, cmdsize, fill = 0) {
  const b = Buffer.alloc(Math.max(cmdsize, 8), fill)
  b.writeUInt32LE(cmd, 0)
  b.writeUInt32LE(cmdsize, 4)
  return b
}

function writeU32(buf, off, value, bigEndian) {
  if (bigEndian) buf.writeUInt32BE(value >>> 0, off)
  else buf.writeUInt32LE(value >>> 0, off)
}

function writeU64(buf, off, value, bigEndian) {
  if (bigEndian) buf.writeBigUInt64BE(BigInt(value), off)
  else buf.writeBigUInt64LE(BigInt(value), off)
}
