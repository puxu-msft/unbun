// lib/containers/elf.mjs — ELF64 段头表解析。
//
// 从 lib/bun-binary.mjs 平移，逻辑与错误文案**逐字保持**：readElfBinary 仍是显式的 ELF-only 入口，
// test/patch/raw-reader.test.mjs 与 test/bun-binary.test.mjs 直接断言这些文案。
// 新增的只有输出契约（sectionList / roles），见 lib/containers/index.mjs。

const SHT_NOBITS = 8

export const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46]

export function isElf(head) {
  return head.length >= 4 && ELF_MAGIC.every((b, i) => head[i] === b)
}

export function parseElf(reader, path) {
  const size = reader.size

  // ELF magic + ELFCLASS64 校验：非 ELF / ELF32 输入若不拦，下方 header 读会静默产垃圾 sections。
  // 放在任何 header 字段读**之前**——短文件也先在此得清晰错。
  const nHead = Math.min(size, 64)
  const head = reader.slice(0, nHead)
  if (!isElf(head)) throw new Error(`readBinary: not an ELF file (bad magic) — ${path}`)
  if (head[4] !== 2) throw new Error(`readBinary: not ELF64 (EI_CLASS=${head[4]}, expected 2) — ${path}`)
  if (size < 64) throw new Error(`readBinary: ELF64 header truncated (${size} bytes) — ${path}`)

  // ELF64 header 关键字段（都在前 64 字节内）。
  const shoff = Number(head.readBigUInt64LE(0x28))
  const shentsize = head.readUInt16LE(0x3a)
  const shnum = head.readUInt16LE(0x3c)
  const shstrndx = head.readUInt16LE(0x3e)

  if (shentsize < 64) throw new Error(`readBinary: ELF64 section header entry size ${shentsize} is smaller than 64 — ${path}`)
  if (shnum === 0) throw new Error(`readBinary: ELF has no section headers — ${path}`)
  if (shstrndx >= shnum) throw new Error(`readBinary: e_shstrndx ${shstrndx} out of range (e_shnum=${shnum}) — ${path}`)
  const shTableSize = shnum * shentsize
  if (!Number.isSafeInteger(shoff) || !Number.isSafeInteger(shTableSize) || !Number.isSafeInteger(shoff + shTableSize) || shoff < 0 || shoff + shTableSize > size) {
    throw new Error(`readBinary: section header table [${shoff}, ${shoff + shTableSize}) out of bounds (file ${size}) — ${path}`)
  }

  // 段头表：读整张表（shnum×shentsize 字节，通常几 KB，紧贴 EOF）一次。
  const shTable = reader.slice(shoff, shTableSize)
  // .shstrtab 段（section 名字表）：先从段头表取 shstrndx 段的 off/size，再读该段一次。strSize 可能是损坏值（合成/坏 ELF）→ 把段末 clamp 到文件末，别让越界读抢在名字扫描守卫前抛「out of bounds」误导； clamp 后损坏的无终止 strtab 仍由下方 null 扫描守卫 fail-loud（对齐旧行为）。
  const strOff = Number(shTable.readBigUInt64LE(shstrndx * shentsize + 0x18))
  const strSize = Number(shTable.readBigUInt64LE(shstrndx * shentsize + 0x20))
  if (!Number.isSafeInteger(strOff) || !Number.isSafeInteger(strSize) || !Number.isSafeInteger(strOff + strSize) || strOff < 0 || strSize < 0 || strOff + strSize > size) {
    throw new Error(`readBinary: section-name table payload [${strOff}, ${strOff + strSize}) out of bounds (file ${size}) — ${path}`)
  }
  const strtab = reader.slice(strOff, strSize) // 名字全在此段内，扫描以段长为界

  const sectionList = []
  for (let i = 0; i < shnum; i++) {
    const e = i * shentsize
    const nameIdx = shTable.readUInt32LE(e)
    const type = shTable.readUInt32LE(e + 4)
    const off = Number(shTable.readBigUInt64LE(e + 0x18))
    const sectionSize = Number(shTable.readBigUInt64LE(e + 0x20))
    if (nameIdx >= strtab.length) {
      throw new Error(`readBinary: section #${i} name offset ${nameIdx} out of range (strtab size ${strtab.length}) — ${path}`)
    }
    // 名字扫描须有越界守卫（never-swallow-errors）：损坏/无终止的 strtab 会让扫描越过段末**死循环
    // hang**。以 strtab 段长为界，越界即 fail-fast throw，别 hang、别静默截断。
    let end = nameIdx
    while (end < strtab.length && strtab[end] !== 0) end++
    if (end >= strtab.length) {
      throw new Error(`readBinary: unterminated section name at strtab offset ${strOff + nameIdx} (corrupt .shstrtab?)`)
    }
    const name = strtab.toString('latin1', nameIdx, end)
    if (!Number.isSafeInteger(off) || !Number.isSafeInteger(sectionSize) || !Number.isSafeInteger(off + sectionSize) || off < 0 || sectionSize < 0) {
      throw new Error(`readBinary: section #${i} ${JSON.stringify(name)} has unsafe offset/size — ${path}`)
    }
    const zerofill = type === SHT_NOBITS
    if (!zerofill && off + sectionSize > size) {
      throw new Error(`readBinary: section #${i} ${JSON.stringify(name)} payload [${off}, ${off + sectionSize}) out of bounds (file ${size}) — ${path}`)
    }
    sectionList.push({ name, off, size: sectionSize, type, zerofill, index: i })
  }

  return {
    format: 'elf',
    sectionList,
    // roles：engine 是 .text + .rodata（spec §3.3）
    engineNames: ['.text', '.rodata'],
    bunName: '.bun',
    native: { shoff, shentsize, shnum },
  }
}
