// 模式 1：Bun AOT（BUNAOT01 v5，Claude 2.1.339+）等长可逆 preload 解锁。
//
// 仅改 3 处共 18 字节，不改变二进制体积、不重写容器段、100% 逐字节可逆：
//   1. BUNAOT01 ImageHeader +0x59：0x01 → 0x00（解除 --no-compile-function-source）
//   2. BUNAOT01 ImageHeader +0x5C：0x00 → 0x01（允许加载外部 preload 代码）
//   3. Offsets.compile_exec_argv：`--no-env-options`（16B）→ 16 个 ASCII 空格（放行 BUN_OPTIONS="--preload=..."）
import { CLEAN, MIXED, PATCHED, UNSUPPORTED, stateOf, substateError, writable } from '../targets/claude/variants.mjs'

export const BUN_TRAILER = Buffer.from('\n---- Bun! ----\n', 'latin1')
export const AOT_MAGIC = Buffer.from('BUNAOT01', 'latin1')
export const SUPPORTED_AOT_FORMAT_VERSION = 5
export const AOT_HEADER_MIN = 392
export const HEADER_NO_COMPILE_SOURCE = 0x59
export const HEADER_COMPILE_INSPECTOR = 0x5c
export const HEADER_STRING_HEADERS_OFFSET = 0xf8
export const STRING_HEADER_STRIDE = 24
export const NO_ENV_OPTIONS = Buffer.from('--no-env-options', 'latin1')
export const NO_ENV_PATCHED = Buffer.from(' '.repeat(NO_ENV_OPTIONS.length), 'latin1')
export const EMBEDDED_PRELOAD_MODULE = '/$bunfs/root/__unbun_preload.js'

const OFFSETS_SIZE = 32
const RECORD_SIZE = 52
const FLAG_SOURCE_HASHES = 1 << 5
const FLAG_BUILTIN_BYTECODE = 1 << 6
const FLAG_BYTECODE_STRING_TABLE = 1 << 7
const FLAG_STARTUP_MODULE_COUNT = 1 << 8
const FLAG_MODULE_INFO_STRING_TABLE = 1 << 9
const FLAG_PRELINKED_MODULE_GRAPH = 1 << 11
const FLAG_RUNTIME_OPTIONS = 1 << 12
const FLAG_LINKED_BYTECODE_PAYLOAD = 1 << 13
const FLAG_COMPILED_PROGRAM = 1 << 14

export const CODE_NOT_AOT = 'aot_preload_not_compiled_program'
export const CODE_GRAPH_UNPARSABLE = 'aot_preload_graph_unparsable'
export const CODE_FORMAT_UNAUDITED = 'aot_preload_format_unaudited'
export const CODE_HEADER_UNAUDITED = 'aot_preload_header_unaudited'
export const CODE_EXEC_ARGV_UNAUDITED = 'aot_preload_exec_argv_unaudited'
export const CODE_EMBEDDED_ACTIVE = 'aot_preload_embedded_module_active'

function locateExecArgvSite(bytes, execAbs, execLen) {
  const execText = bytes.subarray(execAbs, execAbs + execLen).toString('latin1')
  const cleanNeedle = ' --no-env-options'
  const patchedNeedle = ' '.repeat(17)

  const findClean = () => {
    const hits = []
    let pos = 0
    while ((pos = execText.indexOf(cleanNeedle, pos)) !== -1) {
      const end = pos + cleanNeedle.length
      if (end === execText.length || execText[end] === ' ') hits.push(pos + 1)
      pos += 1
    }
    return hits
  }

  const findPatched = () => {
    const hits = []
    let pos = 0
    while ((pos = execText.indexOf(patchedNeedle, pos)) !== -1) {
      const end = pos + patchedNeedle.length
      const prevOk = pos > 0 && execText[pos - 1] !== ' '
      const nextOk = end === execText.length || execText[end] !== ' '
      if (prevOk && nextOk) hits.push(pos + 1)
      pos = end
    }
    return hits
  }

  const cleanHits = findClean()
  const patchedHits = findPatched()
  if (cleanHits.length === 1 && patchedHits.length === 0) {
    return { kind: 'exec-argv', offset: execAbs + cleanHits[0], length: NO_ENV_OPTIONS.length, state: CLEAN }
  }
  if (patchedHits.length === 1 && cleanHits.length === 0) {
    return { kind: 'exec-argv', offset: execAbs + patchedHits[0], length: NO_ENV_OPTIONS.length, state: PATCHED }
  }
  return null
}

function inspectEmbeddedModule(bytes, graphBase, recordsStart, count, execAbs, execLen, moduleName = EMBEDDED_PRELOAD_MODULE) {
  const execText = bytes.subarray(execAbs, execAbs + execLen).toString('latin1')
  const flag = `--preload=${moduleName}`
  const hasFlag = execText.split(/\s+/).includes(flag)
  let record = null
  for (let i = 0; i < count; i++) {
    const rec = recordsStart + i * RECORD_SIZE
    const nameOff = bytes.readUInt32LE(rec)
    const nameLen = bytes.readUInt32LE(rec + 4)
    const cOff = bytes.readUInt32LE(rec + 8)
    const cLen = bytes.readUInt32LE(rec + 12)
    if (nameOff + nameLen > recordsStart - graphBase) continue
    const name = bytes.subarray(graphBase + nameOff, graphBase + nameOff + nameLen).toString('latin1')
    if (name === moduleName) {
      record = { index: i, name, offset: graphBase + cOff, length: cLen }
      break
    }
  }
  return { active: Boolean(hasFlag && record), hasFlag, module: record }
}

export function locateAotProgram(bytes, { moduleName = EMBEDDED_PRELOAD_MODULE } = {}) {
  const trailer = bytes.lastIndexOf(BUN_TRAILER)
  if (trailer === -1) return { error: CODE_NOT_AOT }
  const header = trailer - OFFSETS_SIZE
  if (header < 0) return { error: CODE_GRAPH_UNPARSABLE }
  const byteCountBig = bytes.readBigUInt64LE(header)
  if (byteCountBig > BigInt(header)) return { error: CODE_GRAPH_UNPARSABLE }
  const byteCount = Number(byteCountBig)
  const modulesOffset = bytes.readUInt32LE(header + 8)
  const modulesLength = bytes.readUInt32LE(header + 12)
  const entryPoint = bytes.readUInt32LE(header + 16)
  const execOff = bytes.readUInt32LE(header + 20)
  const execLen = bytes.readUInt32LE(header + 24)
  const flags = bytes.readUInt32LE(header + 28)
  if (!(flags & FLAG_COMPILED_PROGRAM)) return { error: CODE_NOT_AOT }
  if (modulesLength === 0 || modulesLength % RECORD_SIZE !== 0 || modulesOffset + modulesLength > byteCount) {
    return { error: CODE_GRAPH_UNPARSABLE }
  }
  const count = modulesLength / RECORD_SIZE
  if (entryPoint >= count) return { error: CODE_GRAPH_UNPARSABLE }
  if (execOff + execLen > byteCount) return { error: CODE_GRAPH_UNPARSABLE }

  const graphBase = header - byteCount
  const recordsStart = graphBase + modulesOffset
  let at = modulesOffset + modulesLength
  const need = (n) => at + n <= byteCount
  const u32 = (rel) => bytes.readUInt32LE(graphBase + rel)
  if (flags & FLAG_SOURCE_HASHES) { if (!need(count * 4)) return { error: CODE_GRAPH_UNPARSABLE }; at += count * 4 }
  if (flags & FLAG_BUILTIN_BYTECODE) {
    if (!need(4)) return { error: CODE_GRAPH_UNPARSABLE }
    const builtins = u32(at)
    at += 4
    if (!need(builtins * 12)) return { error: CODE_GRAPH_UNPARSABLE }
    at += builtins * 12
  }
  if (flags & FLAG_BYTECODE_STRING_TABLE) { if (!need(8)) return { error: CODE_GRAPH_UNPARSABLE }; at += 8 }
  if (flags & FLAG_STARTUP_MODULE_COUNT) { if (!need(4)) return { error: CODE_GRAPH_UNPARSABLE }; at += 4 }
  if (flags & FLAG_MODULE_INFO_STRING_TABLE) { if (!need(8)) return { error: CODE_GRAPH_UNPARSABLE }; at += 8 }
  if (flags & FLAG_PRELINKED_MODULE_GRAPH) {
    if (!need(12)) return { error: CODE_GRAPH_UNPARSABLE }
    const files = u32(at + 8)
    at += 12
    if (files > count || !need(files * 4)) return { error: CODE_GRAPH_UNPARSABLE }
    at += files * 4
  }
  if (flags & FLAG_RUNTIME_OPTIONS) { if (!need(8)) return { error: CODE_GRAPH_UNPARSABLE }; at += 8 }
  if (flags & FLAG_LINKED_BYTECODE_PAYLOAD) { if (!need(32)) return { error: CODE_GRAPH_UNPARSABLE }; at += 32 }
  if (!need(16)) return { error: CODE_GRAPH_UNPARSABLE }

  const cpRecordAbs = graphBase + at
  const imageOff = u32(at)
  const imageLen = u32(at + 4)
  const entryPointCount = u32(at + 8)
  const cpFlags = u32(at + 12)
  const imageAbs = graphBase + imageOff
  if (imageLen < AOT_HEADER_MIN || imageAbs + imageLen > recordsStart) return { error: CODE_GRAPH_UNPARSABLE }
  if (!bytes.subarray(imageAbs, imageAbs + 8).equals(AOT_MAGIC)) return { error: CODE_GRAPH_UNPARSABLE }

  const headerSize = Number(bytes.readBigUInt64LE(imageAbs + 32))
  const formatVersion = bytes.readUInt32LE(imageAbs + 72)
  if (headerSize !== imageLen) return { error: CODE_GRAPH_UNPARSABLE }
  if (formatVersion !== SUPPORTED_AOT_FORMAT_VERSION) return { error: CODE_FORMAT_UNAUDITED, formatVersion }

  const strHdrOff = bytes.readUInt32LE(imageAbs + HEADER_STRING_HEADERS_OFFSET)
  const strHdrLen = bytes.readUInt32LE(imageAbs + HEADER_STRING_HEADERS_OFFSET + 4)
  if (strHdrLen === 0 || strHdrLen % STRING_HEADER_STRIDE !== 0 || strHdrOff + strHdrLen > imageLen) {
    return { error: CODE_HEADER_UNAUDITED, formatVersion }
  }

  const b59 = bytes[imageAbs + HEADER_NO_COMPILE_SOURCE]
  const b5c = bytes[imageAbs + HEADER_COMPILE_INSPECTOR]
  if ((b59 !== 0 && b59 !== 1) || (b5c !== 0 && b5c !== 1)) {
    return { error: CODE_HEADER_UNAUDITED, formatVersion }
  }

  const execAbs = graphBase + execOff
  const embedded = inspectEmbeddedModule(bytes, graphBase, recordsStart, count, execAbs, execLen, moduleName)
  const headerSites = [
    { kind: 'image-header', id: 'aot-preload:image-header:0', offset: imageAbs + HEADER_NO_COMPILE_SOURCE, length: 1, state: b59 === 1 ? CLEAN : PATCHED, cleanByte: 1, patchedByte: 0 },
    { kind: 'image-header', id: 'aot-preload:image-header:1', offset: imageAbs + HEADER_COMPILE_INSPECTOR, length: 1, state: b5c === 0 ? CLEAN : PATCHED, cleanByte: 0, patchedByte: 1 },
  ]
  const execSite = locateExecArgvSite(bytes, execAbs, execLen)

  return {
    error: null,
    trailer,
    header,
    graphBase,
    byteCount,
    modulesOffset,
    modulesLength,
    recordsStart,
    count,
    entryPoint,
    execOff,
    execLen,
    execAbs,
    flags,
    cpRecordAbs,
    cpFlags,
    entryPointCount,
    imageOff,
    imageLen,
    imageAbs,
    formatVersion,
    embedded,
    headerSites,
    execSite,
  }
}

export function detectAotPreload(bytes) {
  const info = locateAotProgram(bytes)
  if (info.error) {
    return {
      state: UNSUPPORTED,
      code: info.error,
      formatVersion: info.formatVersion ?? null,
      sites: 0,
      substates: [],
      embedded: { active: false, hasFlag: false, module: null },
    }
  }
  if (!info.execSite) {
    return {
      state: UNSUPPORTED,
      code: CODE_EXEC_ARGV_UNAUDITED,
      formatVersion: info.formatVersion,
      sites: info.headerSites.length,
      substates: info.headerSites.map(({ id, offset, length, state }) => ({ id, offset, length, state })),
      embedded: info.embedded,
    }
  }
  const allSites = [
    ...info.headerSites,
    { ...info.execSite, id: 'aot-preload:exec-argv:0' },
  ]
  const state = stateOf(allSites.map((s) => s.state))
  return {
    state,
    code: null,
    formatVersion: info.formatVersion,
    sites: allSites.length,
    substates: allSites.map(({ id, offset, length, state: siteState }) => ({ id, offset, length, state: siteState })),
    embedded: info.embedded,
  }
}

function writeAotUnlock(bytes, targetState, options) {
  const output = writable(bytes, options)
  const info = locateAotProgram(output)
  if (info.error) throw substateError(`aot-preload cannot modify binary (${info.error})`)
  if (!info.execSite) throw substateError(`aot-preload cannot modify binary (${CODE_EXEC_ARGV_UNAUDITED})`)
  if (targetState === CLEAN && info.embedded.active) {
    throw substateError(`cannot lock AOT preload headers while embedded preload module is active (${CODE_EMBEDDED_ACTIVE}); use aot restore instead`)
  }
  let edits = 0
  for (const site of info.headerSites) {
    const want = targetState === PATCHED ? site.patchedByte : site.cleanByte
    if (output[site.offset] !== want) {
      output[site.offset] = want
      edits++
    }
  }
  const wantExec = targetState === PATCHED ? NO_ENV_PATCHED : NO_ENV_OPTIONS
  if (!output.subarray(info.execSite.offset, info.execSite.offset + wantExec.length).equals(wantExec)) {
    wantExec.copy(output, info.execSite.offset)
    edits++
  }
  return { bytes: output, edits }
}

export function applyAotUnlock(bytes, options) {
  return writeAotUnlock(bytes, PATCHED, options)
}

export function reverseAotUnlock(bytes, options) {
  return writeAotUnlock(bytes, CLEAN, options)
}
