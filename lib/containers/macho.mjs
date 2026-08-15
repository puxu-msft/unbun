// lib/containers/macho.mjs — Mach-O 64 位 thin 二进制的 segment / section 解析。
//
// 事实基线（spec §2，只读实测）：Bun 1.3.14 从 Linux 交叉编译的 bun-darwin-arm64 / bun-darwin-x64
// 产物。Bun 载荷在 **`__BUN` segment 下的 `__bun` section**（不是 ELF/PE 那样的顶层 `.bun`），
// trailer 精确结束于 section 末尾；诱饵 magic 落在 `__TEXT,__cstring`（对应 ELF `.rodata`、PE `.rdata`）。
//
// section 名在 Mach-O 里**只有配上 segment 才唯一**（`__TEXT,__const` 与 `__DATA_CONST,__const` 是两个
// 不同的东西），故 map 的键是 `__SEG,__sect` 复合名。
//
// 与 exp/exact-replay/js/macho-normalizer.mjs 的关系：那个解析 LC_CODE_SIGNATURE 与 __LINKEDIT，
// 服务于签名归一化，且整块读进内存；这里走 reader 的按需读、只解 segment/section 表。二者关注点不同，
// 不合并——合并会让容器层背上签名语义。

const LC_SEGMENT_64 = 0x19
const SEGMENT_CMD_SIZE = 72
const SECTION_SIZE = 80
const MACHO_HEADER_SIZE = 32

// SECTION_TYPE 掩码下的零填充类型：文件里没有对应字节，offset 通常为 0。
const SECTION_TYPE_MASK = 0xff
const ZEROFILL_TYPES = new Set([0x1 /* S_ZEROFILL */, 0xc /* S_GB_ZEROFILL */, 0x12 /* S_THREAD_LOCAL_ZEROFILL */])

// 返回 { bits, bigEndian, fat } 或 null（不是 Mach-O 家族）。
export function machoFlavor(head) {
  if (head.length < 4) return null
  const le = head.readUInt32LE(0)
  const be = head.readUInt32BE(0)
  if (le === 0xfeedfacf) return { bits: 64, bigEndian: false }
  if (be === 0xfeedfacf) return { bits: 64, bigEndian: true }
  if (le === 0xfeedface) return { bits: 32, bigEndian: false }
  if (be === 0xfeedface) return { bits: 32, bigEndian: true }
  if (be === 0xcafebabe || be === 0xcafebabf || le === 0xcafebabe || le === 0xcafebabf) return { fat: true }
  return null
}

export function isMacho(head) {
  return machoFlavor(head) !== null
}

export function parseMacho(reader, path) {
  const size = reader.size
  const head = reader.slice(0, Math.min(size, 4))
  const flavor = machoFlavor(head)

  // fat/universal 与 32 位都**显式拒绝**（spec §3.6）：隐式选架构是猜测，且当前无真实样本可验。
  if (flavor?.fat) {
    throw new Error(`readBinary: fat/universal Mach-O is not supported; extract a single architecture first (e.g. \`lipo -thin arm64 -output <thin> ${path}\`) — ${path}`)
  }
  if (flavor?.bits === 32) {
    throw new Error(`readBinary: 32-bit Mach-O is not supported (Bun only produces 64-bit binaries) — ${path}`)
  }
  if (!flavor) throw new Error(`readBinary: not a Mach-O file — ${path}`)

  const { bigEndian } = flavor
  if (size < MACHO_HEADER_SIZE) throw new Error(`readBinary: Mach-O header truncated (${size} bytes) — ${path}`)

  const header = reader.slice(0, MACHO_HEADER_SIZE)
  const u32 = (buf, off) => (bigEndian ? buf.readUInt32BE(off) : buf.readUInt32LE(off))
  const u64 = (buf, off) => Number(bigEndian ? buf.readBigUInt64BE(off) : buf.readBigUInt64LE(off))

  const cputype = u32(header, 4)
  const filetype = u32(header, 12)
  const ncmds = u32(header, 16)
  const sizeofcmds = u32(header, 20)

  const commandsEnd = MACHO_HEADER_SIZE + sizeofcmds
  if (!Number.isSafeInteger(commandsEnd) || commandsEnd > size) {
    throw new Error(`readBinary: Mach-O load command region [${MACHO_HEADER_SIZE}, ${commandsEnd}) exceeds the file (${size}) — ${path}`)
  }
  if (ncmds === 0) throw new Error(`readBinary: Mach-O has no load commands — ${path}`)

  const commands = reader.slice(MACHO_HEADER_SIZE, sizeofcmds)
  const sectionList = []
  let cursor = 0

  for (let i = 0; i < ncmds; i++) {
    if (cursor + 8 > sizeofcmds) throw new Error(`readBinary: truncated Mach-O load command #${i} — ${path}`)
    const cmd = u32(commands, cursor)
    const cmdsize = u32(commands, cursor + 4)
    if (cmdsize < 8 || cmdsize % 4 !== 0) {
      throw new Error(`readBinary: invalid cmdsize ${cmdsize} for Mach-O load command #${i} — ${path}`)
    }
    if (cursor + cmdsize > sizeofcmds) throw new Error(`readBinary: truncated Mach-O load command #${i} (cmdsize ${cmdsize}) — ${path}`)

    if (cmd === LC_SEGMENT_64) {
      if (cmdsize < SEGMENT_CMD_SIZE) {
        throw new Error(`readBinary: truncated Mach-O segment command #${i} (cmdsize ${cmdsize}) — ${path}`)
      }
      const segment = readFixedName(commands, cursor + 8)
      const nsects = u32(commands, cursor + 64)
      const needed = SEGMENT_CMD_SIZE + nsects * SECTION_SIZE
      if (needed > cmdsize) {
        throw new Error(`readBinary: Mach-O segment ${JSON.stringify(segment)} declares ${nsects} sections but cmdsize is ${cmdsize} — ${path}`)
      }
      for (let s = 0; s < nsects; s++) {
        const sr = cursor + SEGMENT_CMD_SIZE + s * SECTION_SIZE
        const sectionName = readFixedName(commands, sr)
        const sectionSize = u64(commands, sr + 40)
        const offset = u32(commands, sr + 48)
        const flags = u32(commands, sr + 64)
        const zerofill = ZEROFILL_TYPES.has(flags & SECTION_TYPE_MASK)
        const name = `${segment},${sectionName}`

        if (!Number.isSafeInteger(offset + sectionSize)) {
          throw new Error(`readBinary: Mach-O section ${JSON.stringify(name)} has unsafe offset/size — ${path}`)
        }
        // 零填充 section 在文件里没有字节（offset 常为 0），不参与越界判定——否则合法文件会被误拒。
        if (!zerofill && offset + sectionSize > size) {
          throw new Error(`readBinary: Mach-O section ${JSON.stringify(name)} payload [${offset}, ${offset + sectionSize}) out of bounds (file ${size}) — ${path}`)
        }

        sectionList.push({
          name,
          off: offset,
          size: zerofill ? 0 : sectionSize,
          segment,
          section: sectionName,
          flags,
          zerofill,
          vmSize: sectionSize,
          index: sectionList.length,
        })
      }
    }
    cursor += cmdsize
  }

  // ncmds 必须恰好吃满 sizeofcmds：对不上说明头部字段互相矛盾，继续解会产垃圾。
  if (cursor !== sizeofcmds) {
    throw new Error(`readBinary: Mach-O ncmds (${ncmds}) does not consume sizeofcmds (${sizeofcmds}, consumed ${cursor}) — ${path}`)
  }

  return {
    format: 'macho',
    sectionList,
    // roles：engine 是 __TEXT,__text + __TEXT,__cstring + __TEXT,__const。
    // 这是**有文档的近似**、不是等价：ELF 的 .rodata 在 Mach-O 分散于 __TEXT,__cstring、__TEXT,__const
    // 和 __DATA_CONST,__const；后者留给 layout 的余项。见 docs/bun-sfx-format.md。
    engineNames: ['__TEXT,__text', '__TEXT,__cstring', '__TEXT,__const'],
    bunName: '__BUN,__bun',
    native: { cputype, filetype, ncmds, sizeofcmds, bigEndian },
  }
}

function readFixedName(buf, offset) {
  const end = Math.min(offset + 16, buf.length)
  let stop = offset
  while (stop < end && buf[stop] !== 0) stop++
  return buf.toString('latin1', offset, stop)
}
