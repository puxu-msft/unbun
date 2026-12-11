import { performance } from 'node:perf_hooks'

import { openFileReader } from '../../io/raw-reader.mjs'
import { CLAUDE_FEATURE_NAMES, claudeFeatureRegistry } from './index.mjs'
import { ABSENT } from './variants.mjs'

const VERSION_ANCHOR = Buffer.from('overview",VERSION:"', 'latin1')
const AOT_VERSION_ANCHOR = Buffer.from('Claude-User (claude-code/', 'latin1')
const BUN_TRAILER = Buffer.from('\n---- Bun! ----\n', 'latin1')
const AOT_MAGIC = Buffer.from('BUNAOT01', 'latin1')
const AOT_TAIL_SCAN = 2 * 1024 * 1024
const AOT_HEADER_MIN = 392
const AOT_TEXT_SECTION_INDEX = 13
const FLAG_COMPILED_PROGRAM = 1 << 14
const VERSION_MAX_LENGTH = 24
const VERSION_PATTERN = /^\d+(?:\.\d+)*$/
const CANDIDATE_RADIUS = 8_000
const CLAUDE_FEATURES = new Set(CLAUDE_FEATURE_NAMES)

function validateRange(range, size) {
  if (!Array.isArray(range) || range.length !== 2) throw new TypeError('probe window must be a [start, end] pair')
  const [start, end] = range
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > size) {
    throw new RangeError(`probe window [${start}, ${end}) is outside binary size ${size}`)
  }
  return [start, end]
}

function mergeRanges(ranges) {
  const merged = []
  for (const [start, end] of [...ranges].sort((left, right) => left[0] - right[0] || left[1] - right[1])) {
    const previous = merged.at(-1)
    if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end)
    else merged.push([start, end])
  }
  return merged
}

function readRanges(reader, ranges) {
  return ranges.map(([start, end]) => ({ offset: start, bytes: reader.slice(start, end - start) }))
}

function sliceFromCache(cache, start, end) {
  const containing = cache.find((window) => window.offset <= start && window.offset + window.bytes.length >= end)
  if (!containing) throw new Error(`probe window [${start}, ${end}) was not read`)
  const localStart = start - containing.offset
  return { offset: start, bytes: containing.bytes.subarray(localStart, localStart + end - start) }
}

function featureSlices(cache, ranges) {
  return mergeRanges(ranges).map(([start, end]) => sliceFromCache(cache, start, end))
}

function extractVersion(windows) {
  for (let windowIndex = windows.length - 1; windowIndex >= 0; windowIndex--) {
    const bytes = windows[windowIndex].bytes
    const anchor = bytes.lastIndexOf(VERSION_ANCHOR)
    if (anchor === -1) continue
    const start = anchor + VERSION_ANCHOR.length
    const end = bytes.indexOf(0x22, start)
    if (end === -1 || end - start > VERSION_MAX_LENGTH) continue
    const version = bytes.subarray(start, end).toString('latin1')
    if (VERSION_PATTERN.test(version)) return version
  }
  return null
}

// BUNAOT01（Claude 2.1.339+）不再内嵌 JS 源码，版本号位于 AOT 镜像 Text 段中；优先复用已读窗口里的 trailer，只读 32B Offsets 与 392B 镜像头，再只切 Text 段搜 UA 锚点。
function extractAotVersion(reader, cachedWindows = []) {
  const size = reader.size
  if (size < 48) return null
  let trailer = -1
  for (let i = cachedWindows.length - 1; i >= 0; i--) {
    const local = cachedWindows[i].bytes.lastIndexOf(BUN_TRAILER)
    if (local !== -1) {
      trailer = cachedWindows[i].offset + local
      break
    }
  }
  if (trailer === -1) {
    const tailStart = Math.max(0, size - AOT_TAIL_SCAN)
    const tail = reader.slice(tailStart, size - tailStart)
    const localTrailer = tail.lastIndexOf(BUN_TRAILER)
    if (localTrailer === -1) return null
    trailer = tailStart + localTrailer
  }
  const header = trailer - 32
  if (header < 0) return null
  const oh = reader.slice(header, 32)
  const byteCountBig = oh.readBigUInt64LE(0)
  const modulesOffset = oh.readUInt32LE(8)
  const modulesLength = oh.readUInt32LE(12)
  const flags = oh.readUInt32LE(28)
  if (!(flags & FLAG_COMPILED_PROGRAM) || byteCountBig > BigInt(header)) return null
  const byteCount = Number(byteCountBig)
  if (modulesLength === 0 || modulesLength % 52 !== 0 || modulesOffset + modulesLength > byteCount) return null
  const graphBase = header - byteCount
  const count = modulesLength / 52
  const optStart = modulesOffset + modulesLength
  const optLen = byteCount - optStart
  if (optLen < 16) return null
  const opt = reader.slice(graphBase + optStart, optLen)
  let at = 0
  const skip = (n) => { if (at + n > optLen) return false; at += n; return true }
  if ((flags & (1 << 5)) && !skip(count * 4)) return null
  if (flags & (1 << 6)) {
    if (at + 4 > optLen) return null
    const builtins = opt.readUInt32LE(at)
    if (!skip(4 + builtins * 12)) return null
  }
  if ((flags & (1 << 7)) && !skip(8)) return null
  if ((flags & (1 << 8)) && !skip(4)) return null
  if ((flags & (1 << 9)) && !skip(8)) return null
  if (flags & (1 << 11)) {
    if (at + 12 > optLen) return null
    const files = opt.readUInt32LE(at + 8)
    if (files > count || !skip(12 + files * 4)) return null
  }
  if ((flags & (1 << 12)) && !skip(8)) return null
  if ((flags & (1 << 13)) && !skip(32)) return null
  if (at + 16 > optLen) return null
  const imageOff = opt.readUInt32LE(at)
  const imageLen = opt.readUInt32LE(at + 4)
  const imageAbs = graphBase + imageOff
  if (imageLen < AOT_HEADER_MIN || imageAbs + imageLen > graphBase + modulesOffset) return null
  const hdr = reader.slice(imageAbs, AOT_HEADER_MIN)
  if (!hdr.subarray(0, 8).equals(AOT_MAGIC)) return null
  const textOff = hdr.readUInt32LE(112 + AOT_TEXT_SECTION_INDEX * 8)
  const textLen = hdr.readUInt32LE(112 + AOT_TEXT_SECTION_INDEX * 8 + 4)
  if (textLen === 0 || textOff + textLen > imageLen) return null
  const text = reader.slice(imageAbs + textOff, textLen)
  const hit = text.indexOf(AOT_VERSION_ANCHOR)
  if (hit === -1) return null
  const start = hit + AOT_VERSION_ANCHOR.length
  const end = text.indexOf(0x3b, start)
  if (end === -1 || end - start > VERSION_MAX_LENGTH) return null
  const version = text.subarray(start, end).toString('latin1')
  return VERSION_PATTERN.test(version) ? version : null
}

function substateKind(id) {
  return id.replace(/:\d+$/, '')
}

export function normalizeSubstates(feature, windows, size) {
  // 带跨窗语义的 feature 先收原始站点、跨窗合并，再一次性定序号与缺失占位——单窗视角判不出
  // 「站点真缺失」还是「站点在别的窗里」（见 channels 的 observe_raw_sites 注释）。
  if (typeof feature.observe_raw_sites === 'function' && typeof feature.aggregate_raw_sites === 'function') {
    const raw = windows.flatMap((window) => feature.observe_raw_sites(window.bytes, window.offset).map((record) => ({
      ...record,
      offset: record.offset + window.offset,
    })))
    return feature.aggregate_raw_sites(raw, size ?? windows.reduce((end, window) => Math.max(end, window.offset + window.bytes.length), 0))
  }
  const records = windows.flatMap((window) => feature.observe_substates(window.bytes).map((record) => ({
    ...record,
    offset: record.offset + window.offset,
    id: substateKind(record.id),
  })))
  const indexes = new Map()
  return records.map((record) => {
    // absent 占位（`channels:<kind>:absent`）不是真实站点，也没有序号可言：substateKind 的
    // `/:\d+$/` 剥不掉它的后缀，若照常补序号会得到 `...:absent:0`，与 full detect 不等。
    if (record.state === ABSENT) return record
    const kind = record.id
    const index = indexes.get(kind) ?? 0
    indexes.set(kind, index + 1)
    // 序号无条件保留（与 Python 的 `f"{kind}:{index}"` 一致）。曾按「该 kind 只有一个站点
    // 就省略序号」处理，导致 windowed 与 full 的 id 分歧，只能靠单站点守卫回落 full 掩盖。
    return { ...record, id: `${kind}:${index}` }
  })
}

function candidateRanges(feature, discoveryWindows, size) {
  if (!CLAUDE_FEATURES.has(feature.name)) return null
  // 候选窗回答的是「该去哪里看」，不是「对外报告哪些站点」，所以它必须读**原始**站点而不是聚合后的对外视图。
  // 聚合按声明过的 site kind 投影，会丢掉诊断哨兵——channels 的「锚点在而条件读不懂」正是这种形态：它不产生站点，于是候选窗绕开了它，窗口化 detect 无从重新算出 unparsable，而 full detect 报 unsupported。
  // 实测过这条分歧（malformed 锚点距其余站点 30000 字节：full unsupported、`probeClaudeBinary` clean），它让生产 status 的 fail-closed 声称不成立。哨兵只活在这条路径上：`aggregate_raw_sites` 照旧把它投影掉，对外 substate 不变。
  const records = typeof feature.observe_raw_sites === 'function'
    ? discoveryWindows.flatMap((window) => feature.observe_raw_sites(window.bytes, window.offset)
      .map((record) => ({ ...record, offset: record.offset + window.offset })))
    : normalizeSubstates(feature, discoveryWindows, size)
  return mergeRanges(records
    .filter((record) => record.state !== ABSENT)
    .map((record) => [
      Math.max(0, record.offset - CANDIDATE_RADIUS),
      Math.min(size, record.offset + record.length + CANDIDATE_RADIUS),
    ]))
}

// fail-closed 的核心：候选区间必须完整落在已读的 discovery 窗内才敢只看窗口，否则回落 full
// detect。曾另有一条「source-exec 候选不得跨越 32MB discovery 边界」的规则，随 source-exec 改用
// 全文件锚点 census 而失效——已经没有 discovery 边界可跨了。
function candidatesComplete(feature, ranges, discoveryWindows) {
  return ranges.every(([start, end]) => discoveryWindows.some(
    (window) => window.offset <= start && window.offset + window.bytes.length >= end,
  ))
}

function featureStatus(detected, substates) {
  return {
    state: detected.state,
    sites: Array.isArray(detected.sites) ? detected.sites.length : detected.sites,
    detail_codes: detected.code ? [detected.code] : [],
    substates,
  }
}

export function inspectClaudeBytes(bytes, { features = claudeFeatureRegistry.features() } = {}) {
  if (!Buffer.isBuffer(bytes)) throw new TypeError('Claude binary inspection requires a Buffer')
  const featureStatuses = Object.fromEntries(features.map((feature) => {
    const detected = feature.detect(bytes)
    return [feature.name, featureStatus(detected, feature.observe_substates(bytes))]
  }))
  return {
    embeddedVersion: extractVersion([{ offset: 0, bytes }]) ?? extractAotVersion({ size: bytes.length, slice: (offset, length) => bytes.subarray(offset, offset + length) }),
    states: Object.fromEntries(Object.entries(featureStatuses).map(([name, status]) => [name, status.state])),
    features: featureStatuses,
  }
}

export function probeClaudeBinary(path, options = {}) {
  const openReader = options.openReader ?? openFileReader
  const features = options.features ?? claudeFeatureRegistry.features()
  const now = options.now ?? (() => performance.now())
  const started = now()
  const reader = openReader(path)

  try {
    const rangesByFeature = new Map(features.map((feature) => [
      feature,
      (feature.probe_windows(reader) ?? []).map((range) => validateRange(range, reader.size)),
    ]))
    const allRanges = [...rangesByFeature.values()].flat()
    const cachedWindows = readRanges(reader, mergeRanges(allRanges))
    const version = extractVersion(cachedWindows) ?? extractAotVersion(reader, cachedWindows)
    const versionFinished = now()
    const statuses = {}
    const byFeature = {}
    let fullBytes = null

    const getFullBytes = () => {
      if (fullBytes) return fullBytes
      const cachedFull = cachedWindows.find((window) => window.offset === 0 && window.bytes.length === reader.size)
      fullBytes = cachedFull?.bytes ?? reader.slice(0, reader.size)
      return fullBytes
    }

    let featureStarted = versionFinished
    for (const feature of features) {
      const ranges = rangesByFeature.get(feature)
      const discoveryWindows = featureSlices(cachedWindows, ranges)
      const candidates = candidateRanges(feature, discoveryWindows, reader.size)
      const complete = candidates == null || candidates.length > 0 && candidatesComplete(feature, candidates, discoveryWindows)
      const windows = candidates == null || !complete ? discoveryWindows : featureSlices(cachedWindows, candidates)
      const detected = complete ? feature.detect_windows(windows) : null
      // 回退全量扫描：窗口化判不出来时以正确性优先。**但它会掩盖窗口化本身的退化**——窗口化整体
      // 失效时，生产路径照样给出正确结果，于是任何走 `probeClaudeBinary` 的测试都看不到信号。
      //
      // 因此窗口化必须由**独立 oracle** 看守，不能靠这条路径上的用例。实测（MSR2-02）：把
      // `normalizeSubstates` 的窗口聚合砍成只取第一个窗、或把 `probe_windows` 塌缩成最后一个窗，
      // `cross-version-anchors.test.mjs` 全绿——它走的正是这里。看守它的是 `session-gc.test.mjs`
      // 的 `windowed detection equals full detection on <version>` 与 `cross-window aggregation`，
      // 以及 Python 的 `test_site_grammar_live_windows.py`。改动窗口化时请连带跑那几条。
      //
      // 更隐蔽的一支：windowed 报 `clean` 而 full 应为 `mixed`。回退只在 `unsupported` 时触发，
      // 这一支连回退都没有，于是 `unbun cc status` 会**少报**已打补丁的站点。
      if (detected == null || detected.state === 'unsupported') {
        const bytes = getFullBytes()
        statuses[feature.name] = featureStatus(feature.detect(bytes), feature.observe_substates(bytes))
      } else {
        statuses[feature.name] = featureStatus(detected, normalizeSubstates(feature, windows, reader.size))
      }
      const featureFinished = now()
      byFeature[feature.name] = featureFinished - featureStarted
      featureStarted = featureFinished
    }

    const finished = now()
    return {
      version,
      size: reader.size,
      timing: {
        version_ms: versionFinished - started,
        features_ms: finished - versionFinished,
        total_ms: finished - started,
        by_feature_ms: byFeature,
      },
      features: statuses,
    }
  } finally {
    reader.close()
  }
}