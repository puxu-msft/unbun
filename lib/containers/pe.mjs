// lib/containers/pe.mjs — PE32+（Windows）section 表解析。
//
// 事实基线（spec §2，只读实测）：真实 claude.exe 2.1.233，320,400,544 字节，12 个 section，
// Bun 载荷在 `.bun`（PointerToRawData=95,164,416，SizeOfRawData=225,225,728，VirtualSize=225,225,276）。
//
// 两个非显然的真实行为，都由实测而非推断确定：
//
//  ① **窗口取 VirtualSize，不取 SizeOfRawData**。后者按 FileAlignment 向上填零对齐；真实 exe 里多出
//     452 字节零填充。Bun trailer 精确结束于 PointerToRawData + VirtualSize（真实 exe 与 tiny 交叉编译
//     产物两例均精确对齐），与 ELF「trailer 恒在 .bun 尾」的不变量一致。但 .data 这类 BSS 式 section
//     的 VirtualSize 反而**大于** SizeOfRawData（实测 2,270,072 vs 129,024），文件里并没有那么多字节，
//     故规则是 min(VirtualSize || SizeOfRawData, SizeOfRawData)。
//
//  ② **section 名会撞**。PE 名字段只有 8 字节，更长的名字被截断；真实 claude.exe 的第 7、8 个 section
//     因此都叫 `__DATA,_`。纯 name→section 映射会静默丢掉一个 —— 与 lib/naming.mjs 里
//     uniqueAssetName 当年解决的「同 basename 资产静默覆盖」是同一类缺陷。故除 map 外必须给出
//     完整有序的 sectionList。

const DOS_MAGIC_M = 0x4d
const DOS_MAGIC_Z = 0x5a
const COFF_HEADER_SIZE = 20
const SECTION_ENTRY_SIZE = 40
const SYMBOL_ENTRY_SIZE = 18

export function isPe(head) {
  return head.length >= 2 && head[0] === DOS_MAGIC_M && head[1] === DOS_MAGIC_Z
}

export function parsePe(reader, path) {
  const size = reader.size
  if (size < 0x40) throw new Error(`readBinary: PE DOS header truncated (${size} bytes) — ${path}`)

  const lfanew = reader.u32(0x3c)
  const peHeaderEnd = lfanew + 4 + COFF_HEADER_SIZE
  if (!Number.isSafeInteger(lfanew) || lfanew < 0 || peHeaderEnd > size) {
    throw new Error(`readBinary: PE header offset ${lfanew} out of bounds (file ${size}) — ${path}`)
  }

  const signature = reader.toString('latin1', lfanew, lfanew + 4)
  if (signature !== 'PE\0\0') {
    throw new Error(`readBinary: bad PE signature ${JSON.stringify(signature)} at ${lfanew} — ${path}`)
  }

  const coff = reader.slice(lfanew + 4, COFF_HEADER_SIZE)
  const machine = coff.readUInt16LE(0)
  const numberOfSections = coff.readUInt16LE(2)
  const pointerToSymbolTable = coff.readUInt32LE(8)
  const numberOfSymbols = coff.readUInt32LE(12)
  const sizeOfOptionalHeader = coff.readUInt16LE(16)

  if (numberOfSections === 0) throw new Error(`readBinary: PE has no sections — ${path}`)

  const optionalHeaderOff = lfanew + 4 + COFF_HEADER_SIZE
  // PE32+ 判定读 optional header 的 magic（0x20b）。optional header 为空是合法 COFF 目标文件，
  // 但不是可执行 SFX —— 不猜，直接拒。
  if (sizeOfOptionalHeader < 2 || optionalHeaderOff + sizeOfOptionalHeader > size) {
    throw new Error(`readBinary: PE optional header [${optionalHeaderOff}, ${optionalHeaderOff + sizeOfOptionalHeader}) out of bounds (file ${size}) — ${path}`)
  }
  const optMagic = reader.u16(optionalHeaderOff)
  if (optMagic !== 0x20b) {
    throw new Error(`readBinary: not PE32+ (optional header magic 0x${optMagic.toString(16)}, expected 0x20b) — ${path}`)
  }

  const sectionTableOff = optionalHeaderOff + sizeOfOptionalHeader
  const sectionTableSize = numberOfSections * SECTION_ENTRY_SIZE
  if (!Number.isSafeInteger(sectionTableOff + sectionTableSize) || sectionTableOff + sectionTableSize > size) {
    throw new Error(`readBinary: PE section table [${sectionTableOff}, ${sectionTableOff + sectionTableSize}) out of bounds (file ${size}) — ${path}`)
  }

  const table = reader.slice(sectionTableOff, sectionTableSize)
  const resolveLongName = makeLongNameResolver(reader, pointerToSymbolTable, numberOfSymbols, size, path)

  const sectionList = []
  for (let i = 0; i < numberOfSections; i++) {
    const e = i * SECTION_ENTRY_SIZE
    const rawName = table.toString('latin1', e, e + 8).replace(/\0+$/, '')
    const name = resolveLongName(rawName)
    const virtualSize = table.readUInt32LE(e + 8)
    const virtualAddress = table.readUInt32LE(e + 12)
    const rawSize = table.readUInt32LE(e + 16)
    const rawPtr = table.readUInt32LE(e + 20)
    const characteristics = table.readUInt32LE(e + 36)

    // 见文件头 ①：VirtualSize 是真载荷长度，但 BSS 式 section 的 VirtualSize 可能超出文件实有字节。
    const fileSize = virtualSize > 0 ? Math.min(virtualSize, rawSize) : rawSize

    if (!Number.isSafeInteger(rawPtr + rawSize)) {
      throw new Error(`readBinary: PE section #${i} ${JSON.stringify(name)} has unsafe offset/size — ${path}`)
    }
    // 越界判定用 rawSize（文件里实际占用的字节），不用收窄后的 fileSize。
    if (rawSize > 0 && rawPtr + rawSize > size) {
      throw new Error(`readBinary: PE section #${i} ${JSON.stringify(name)} payload [${rawPtr}, ${rawPtr + rawSize}) out of bounds (file ${size}) — ${path}`)
    }

    sectionList.push({
      name,
      off: rawPtr,
      size: fileSize,
      virtualSize,
      virtualAddress,
      rawSize,
      characteristics,
      zerofill: rawSize === 0,
      index: i,
    })
  }

  return {
    format: 'pe',
    sectionList,
    // roles：engine 是 .text + .rdata（PE 的只读数据段叫 .rdata，**不是** ELF 的 .rodata）
    engineNames: ['.text', '.rdata'],
    bunName: '.bun',
    native: { machine, numberOfSections, sectionTableOff, sizeOfOptionalHeader, pointerToSymbolTable, numberOfSymbols },
  }
}

// PE 长名机制：名字字段写成 `/nnn`，nnn 是 COFF 字符串表内的十进制字节偏移。
// Bun 产物 PointerToSymbolTable=0（无符号表），实际不触发；但不能因此静默留个截断名字。
function makeLongNameResolver(reader, pointerToSymbolTable, numberOfSymbols, size, path) {
  if (pointerToSymbolTable === 0) return (name) => name

  const stringTableOff = pointerToSymbolTable + numberOfSymbols * SYMBOL_ENTRY_SIZE
  if (!Number.isSafeInteger(stringTableOff) || stringTableOff < 0 || stringTableOff + 4 > size) {
    throw new Error(`readBinary: PE COFF string table @${stringTableOff} out of bounds (file ${size}) — ${path}`)
  }
  const declared = reader.u32(stringTableOff)
  const available = size - stringTableOff
  // 损坏的长度头会让下面的名字扫描越界；clamp 到文件末，无终止仍由扫描守卫 fail-loud（与 ELF 同策略）。
  const tableSize = Math.min(Math.max(declared, 4), available)
  const table = reader.slice(stringTableOff, tableSize)

  return (name) => {
    if (!name.startsWith('/')) return name
    const offset = Number(name.slice(1))
    if (!Number.isInteger(offset) || offset < 4 || offset >= table.length) {
      throw new Error(`readBinary: PE long section name ${JSON.stringify(name)} points outside the COFF string table (size ${table.length}) — ${path}`)
    }
    let end = offset
    while (end < table.length && table[end] !== 0) end++
    if (end >= table.length) {
      throw new Error(`readBinary: unterminated PE long section name at string-table offset ${offset} — ${path}`)
    }
    return table.toString('latin1', offset, end)
  }
}
