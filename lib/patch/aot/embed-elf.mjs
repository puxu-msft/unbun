// 模式 2：容器级 ELF64 `.bun` 自包含 preload 追加器（无需 BUN_OPTIONS 环境变量）。
// 核心不变量：绝不移动 AOT 原始载荷的任何字节——只原地翻转 BUNAOT01 头里 +0x59=0、+0x5C=1 两字节，在模块表前追加 `/$bunfs/root/__unbun_preload.js` 源码，在模块表末尾追加一条 52 字节 JS 模块记录，若设置了 HAS_SOURCE_HASHES 则在 hash 表尾追加一个 0u32，向 compile_exec_argv 追加 `--preload=...`，清除 FLAG_SOURCE_TEXT_CONTIGUOUS，并只延伸尾部 PT_LOAD 与 PT_BUN_AOT（保持 rodata 与 RX AOT 段地址不变）。
import {
  BUN_TRAILER,
  EMBEDDED_PRELOAD_MODULE,
  HEADER_COMPILE_INSPECTOR,
  HEADER_NO_COMPILE_SOURCE,
  locateAotProgram,
} from './preload.mjs'

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46])
const PT_LOAD = 1
const PT_BUN_AOT = 0x6fb00002
const SHT_NOBITS = 8
const SHF_ALLOC = 2
const FLAG_SOURCE_TEXT_CONTIGUOUS = 1 << 4
const FLAG_SOURCE_HASHES = 1 << 5
const RECORD_SIZE = 52
const ALIGN_MOD = 128
const PAGE_ALIGN = 4096

function parseElf64Sections(bytes) {
  if (bytes.length < 64 || !bytes.subarray(0, 4).equals(ELF_MAGIC)) {
    throw new Error('embedPreloadElf: input is not an ELF binary')
  }
  if (bytes[4] !== 2 || bytes[5] !== 1) {
    throw new Error('embedPreloadElf: only little-endian ELF64 is supported')
  }
  const ePhoff = Number(bytes.readBigUInt64LE(32))
  const eShoff = Number(bytes.readBigUInt64LE(40))
  const ePhentsize = bytes.readUInt16LE(54)
  const ePhnum = bytes.readUInt16LE(56)
  const eShentsize = bytes.readUInt16LE(58)
  const eShnum = bytes.readUInt16LE(60)
  const eShstrndx = bytes.readUInt16LE(62)
  if (eShoff + eShnum * eShentsize > bytes.length || eShstrndx >= eShnum) {
    throw new Error('embedPreloadElf: ELF section header table is out of bounds')
  }
  const shstrBase = eShoff + eShstrndx * eShentsize
  const shstrOff = Number(bytes.readBigUInt64LE(shstrBase + 24))
  const shstrSize = Number(bytes.readBigUInt64LE(shstrBase + 32))
  const shstr = bytes.subarray(shstrOff, shstrOff + shstrSize)

  const sections = []
  let bunSection = null
  for (let i = 0; i < eShnum; i++) {
    const so = eShoff + i * eShentsize
    const nameOff = bytes.readUInt32LE(so)
    const type = bytes.readUInt32LE(so + 4)
    const flags = Number(bytes.readBigUInt64LE(so + 8))
    const offset = Number(bytes.readBigUInt64LE(so + 24))
    const size = Number(bytes.readBigUInt64LE(so + 32))
    const zero = shstr.indexOf(0, nameOff)
    const name = shstr.subarray(nameOff, zero === -1 ? shstr.length : zero).toString('latin1')
    const entry = { index: i, name, type, flags, offset, size }
    sections.push(entry)
    if (name === '.bun') bunSection = entry
  }
  if (!bunSection) throw new Error('embedPreloadElf: ELF binary has no .bun section')
  return { ePhoff, eShoff, ePhentsize, ePhnum, eShentsize, eShnum, sections, bunSection }
}

export function embedPreloadElf(rawBytes, preloadSource, { moduleName = EMBEDDED_PRELOAD_MODULE } = {}) {
  if (!Buffer.isBuffer(rawBytes)) throw new TypeError('embedPreloadElf: rawBytes must be a Buffer')
  const sourceBuf = Buffer.isBuffer(preloadSource) ? preloadSource : Buffer.from(String(preloadSource), 'utf8')
  if (sourceBuf.length === 0) throw new Error('embedPreloadElf: preload source must be non-empty')
  const nameBuf = Buffer.from(moduleName, 'latin1')
  if (!moduleName.startsWith('/$bunfs/root/')) {
    throw new Error(`embedPreloadElf: moduleName must live under /$bunfs/root/, got ${JSON.stringify(moduleName)}`)
  }

  const elfInfo = parseElf64Sections(rawBytes)
  const { ePhoff, eShoff, ePhentsize, ePhnum, eShentsize, eShnum, sections, bunSection } = elfInfo
  const bunOff = bunSection.offset
  const bunSize = bunSection.size
  const bunEnd = bunOff + bunSize

  const tailSegments = []
  for (let i = 0; i < ePhnum; i++) {
    const po = ePhoff + i * ePhentsize
    const pType = rawBytes.readUInt32LE(po)
    const pOffset = Number(rawBytes.readBigUInt64LE(po + 8))
    const pFilesz = Number(rawBytes.readBigUInt64LE(po + 32))
    const pMemsz = Number(rawBytes.readBigUInt64LE(po + 40))
    const pEnd = pOffset + pFilesz
    if ((pType === PT_LOAD || pType === PT_BUN_AOT) && pOffset < bunEnd && pEnd >= bunEnd && pEnd - bunEnd < PAGE_ALIGN) {
      tailSegments.push({ po, pFilesz, pMemsz, pEnd })
    }
  }
  if (tailSegments.length === 0) {
    throw new Error('embedPreloadElf: no ELF PT_LOAD/PT_BUN_AOT segment encloses .bun end; refusing to write')
  }
  const slotEnd = tailSegments[0].pEnd
  if (tailSegments.some((seg) => seg.pEnd !== slotEnd)) {
    throw new Error('embedPreloadElf: enclosing PT_LOAD/PT_BUN_AOT segments disagree on end offset; refusing to write')
  }

  for (const sec of sections) {
    if (sec.index === bunSection.index) continue
    if (sec.offset >= bunEnd && sec.offset < slotEnd && sec.type !== SHT_NOBITS && sec.size > 0) {
      throw new Error(`embedPreloadElf: section ${sec.name} overlaps .bun tail padding; refusing to shift`)
    }
    if (sec.offset >= slotEnd && sec.type !== SHT_NOBITS && (sec.flags & SHF_ALLOC) !== 0) {
      throw new Error(`embedPreloadElf: allocated section ${sec.name} follows .bun; refusing to shift`)
    }
  }
  if (ePhoff >= slotEnd) throw new Error('embedPreloadElf: ELF program header table follows .bun; refusing to shift')

  const payloadLen = Number(rawBytes.readBigUInt64LE(bunOff))
  if (8 + payloadLen > bunSize) throw new Error('embedPreloadElf: .bun u64 size prefix exceeds section size')
  const blob = Buffer.from(rawBytes.subarray(bunOff + 8, bunOff + 8 + payloadLen))

  const aot = locateAotProgram(blob, { moduleName })
  if (aot.error) throw new Error(`embedPreloadElf: target is not an audited BUNAOT01 binary (${aot.error})`)
  if (aot.embedded.active || aot.embedded.hasFlag || aot.embedded.module) {
    throw new Error(`embedPreloadElf: ${moduleName} is already embedded; start from a pristine binary`)
  }
  if (aot.byteCount !== aot.header || aot.graphBase !== 0) {
    throw new Error('embedPreloadElf: unexpected Bun blob base offset inside .bun')
  }
  if (aot.execOff < aot.modulesOffset + aot.modulesLength) {
    throw new Error('embedPreloadElf: compile_exec_argv precedes module table; refusing to rewrite')
  }

  // 仅原地翻开 BUNAOT01 头里的两处 preload 开关，其余原始 arena 逐字节不动。
  blob[aot.imageAbs + HEADER_NO_COMPILE_SOURCE] = 0
  blob[aot.imageAbs + HEADER_COMPILE_INSPECTOR] = 1

  const pristineArena = blob.subarray(0, aot.modulesOffset)
  const oldModTable = blob.subarray(aot.modulesOffset, aot.modulesOffset + aot.modulesLength)
  const oldTail = blob.subarray(aot.modulesOffset + aot.modulesLength, aot.header)
  const oldExecArgv = blob.subarray(aot.execOff, aot.execOff + aot.execLen)

  const parts = [pristineArena]
  let cursor = pristineArena.length
  const nameOff = cursor
  const nameWithNul = Buffer.concat([nameBuf, Buffer.from([0])])
  parts.push(nameWithNul)
  cursor += nameWithNul.length

  const srcOff = cursor
  const srcWithNul = Buffer.concat([sourceBuf, Buffer.from([0])])
  parts.push(srcWithNul)
  cursor += srcWithNul.length

  const wantPhase = aot.modulesOffset % ALIGN_MOD
  const padLen = (wantPhase - (cursor % ALIGN_MOD) + ALIGN_MOD) % ALIGN_MOD
  if (padLen > 0) {
    parts.push(Buffer.alloc(padLen))
    cursor += padLen
  }

  const newModOff = cursor
  const newRec = Buffer.alloc(RECORD_SIZE)
  newRec.writeUInt32LE(nameOff, 0)
  newRec.writeUInt32LE(nameBuf.length, 4)
  newRec.writeUInt32LE(srcOff, 8)
  newRec.writeUInt32LE(sourceBuf.length, 12)
  newRec[48] = 1 // encoding = Latin1
  newRec[49] = 1 // loader = js
  newRec[50] = 1 // module_format = esm
  newRec[51] = 0 // side = server
  parts.push(oldModTable, newRec)
  const newModLen = aot.modulesLength + RECORD_SIZE
  cursor += newModLen

  if (aot.flags & FLAG_SOURCE_HASHES) {
    const hashEnd = aot.count * 4
    parts.push(oldTail.subarray(0, hashEnd), Buffer.alloc(4), oldTail.subarray(hashEnd))
    cursor += oldTail.length + 4
  } else {
    parts.push(oldTail)
    cursor += oldTail.length
  }

  const newExecOff = cursor
  const preloadFlag = Buffer.from(`--preload=${moduleName}`, 'latin1')
  const newExecArgv = oldExecArgv.length > 0
    ? Buffer.concat([oldExecArgv, Buffer.from(' ', 'latin1'), preloadFlag])
    : preloadFlag
  const execWithNul = Buffer.concat([newExecArgv, Buffer.from([0])])
  parts.push(execWithNul)
  cursor += execWithNul.length

  const newOffsets = Buffer.alloc(32)
  newOffsets.writeBigUInt64LE(BigInt(cursor), 0)
  newOffsets.writeUInt32LE(newModOff, 8)
  newOffsets.writeUInt32LE(newModLen, 12)
  newOffsets.writeUInt32LE(aot.entryPoint, 16)
  newOffsets.writeUInt32LE(newExecOff, 20)
  newOffsets.writeUInt32LE(newExecArgv.length, 24)
  newOffsets.writeUInt32LE((aot.flags & ~FLAG_SOURCE_TEXT_CONTIGUOUS) >>> 0, 28)
  parts.push(newOffsets, BUN_TRAILER)

  const newBlob = Buffer.concat(parts)
  const sizePrefix = Buffer.alloc(8)
  sizePrefix.writeBigUInt64LE(BigInt(newBlob.length), 0)
  const newBunPayload = Buffer.concat([sizePrefix, newBlob])

  const slotCapacity = slotEnd - bunOff
  const delta = newBunPayload.length <= slotCapacity
    ? 0
    : Math.ceil((newBunPayload.length - slotCapacity) / PAGE_ALIGN) * PAGE_ALIGN
  const newSlotSize = slotCapacity + delta
  const paddedBun = Buffer.concat([newBunPayload, Buffer.alloc(newSlotSize - newBunPayload.length)])

  const out = Buffer.concat([rawBytes.subarray(0, bunOff), paddedBun, rawBytes.subarray(slotEnd)])

  // 更新 e_shoff、尾部 PT_LOAD / PT_BUN_AOT 与后续非分配 section 偏移。
  const newShoff = eShoff + delta
  out.writeBigUInt64LE(BigInt(newShoff), 40)

  for (const seg of tailSegments) {
    out.writeBigUInt64LE(BigInt(seg.pFilesz + delta), seg.po + 32)
    out.writeBigUInt64LE(BigInt(seg.pMemsz + delta), seg.po + 40)
  }

  for (let i = 0; i < eShnum; i++) {
    const so = newShoff + i * eShentsize
    const shOffset = Number(out.readBigUInt64LE(so + 24))
    if (i === bunSection.index) {
      out.writeBigUInt64LE(BigInt(newBunPayload.length), so + 32)
    } else if (shOffset >= slotEnd) {
      out.writeBigUInt64LE(BigInt(shOffset + delta), so + 24)
    }
  }

  verifyEmbeddedPreloadElf(out, sourceBuf, { moduleName })
  return { bytes: out, delta, moduleName, preloadBytes: sourceBuf.length }
}

export function verifyEmbeddedPreloadElf(elfBytes, expectedSource, { moduleName = EMBEDDED_PRELOAD_MODULE } = {}) {
  const { bunSection } = parseElf64Sections(elfBytes)
  const payloadLen = Number(elfBytes.readBigUInt64LE(bunSection.offset))
  if (8 + payloadLen > bunSection.size) {
    throw new Error('verifyEmbeddedPreloadElf: .bun size prefix exceeds updated section size')
  }
  const blob = elfBytes.subarray(bunSection.offset + 8, bunSection.offset + 8 + payloadLen)
  const aot = locateAotProgram(blob, { moduleName })
  if (aot.error) throw new Error(`verifyEmbeddedPreloadElf: rewritten binary failed AOT audit (${aot.error})`)
  if (!aot.embedded.active || !aot.embedded.module) {
    throw new Error(`verifyEmbeddedPreloadElf: embedded preload module ${moduleName} not active after rewrite`)
  }
  const actual = blob.subarray(aot.embedded.module.offset, aot.embedded.module.offset + aot.embedded.module.length)
  const want = Buffer.isBuffer(expectedSource) ? expectedSource : Buffer.from(String(expectedSource), 'utf8')
  if (!actual.equals(want)) {
    throw new Error('verifyEmbeddedPreloadElf: embedded preload bytes do not match input source')
  }
  if (blob[aot.imageAbs + HEADER_NO_COMPILE_SOURCE] !== 0 || blob[aot.imageAbs + HEADER_COMPILE_INSPECTOR] !== 1) {
    throw new Error('verifyEmbeddedPreloadElf: BUNAOT01 unlock header bytes did not land')
  }
  return aot
}
