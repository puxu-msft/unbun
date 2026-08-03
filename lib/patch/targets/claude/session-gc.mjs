import { Feature } from '../../core/feature.mjs'
import {
  ABSENT,
  CLEAN,
  PATCHED,
  UNSUPPORTED,
  findAll,
  normalizeWindows,
  stateOf,
  substateError,
  validateReplay,
  writable,
} from './variants.mjs'

// Claude Code 会自动过期四类会话数据，分属三套互不相干的机制——把它们当成一件事会漏掉两件：
//
//   1. retention sweep（`cleanupPeriodDays`）——收口在一个 cutoff 函数里，19 个调用点全部以
//      `null` 为「本轮不删」。这一类覆盖会话转录、todos、logs、telemetry、shell-snapshots …
//   2. image cache purge——在 sweep 的跳过判断**之前**无条件跑，删掉除当前会话外的全部图片缓存，
//      完全不读 cutoff。
//   3. draft sweep + draft read TTL——固定 24 小时，且有一个调用点在 sweep 编排之外。这两个必须
//      成对处理：只让文件不被删，读取方仍会因为同一个 24 小时阈值拒绝把它还给你，用户可观察
//      行为分毫不变。
//
// 四个替换区间**都不含任何 minified 标识符**（`etf`/`r`/`i`/`qef` 这些名字跨 build 必漂），
// 因此全部可精确逆向。完整取证与每个锚点的 census 见 docs/session-gc/findings.md。
const GRAMMAR_WINDOW = 400
const PROBE_WINDOW = 8_000
const CENSUS_CHUNK = 32 * 1024 * 1024

function buf(text) {
  return Buffer.from(text, 'latin1')
}

function isIdentifierStart(byte) {
  return (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a) || byte === 0x5f || byte === 0x24
}

function isIdentifierPart(byte) {
  return isIdentifierStart(byte) || (byte >= 0x30 && byte <= 0x39)
}

// 返回标识符结束后的下一个偏移；起始字节不合法或长度为 0 时返回 -1。
function skipIdentifier(bytes, offset, limit) {
  if (offset >= limit || !isIdentifierStart(bytes[offset])) return -1
  let cursor = offset + 1
  while (cursor < limit && isIdentifierPart(bytes[cursor])) cursor++
  return cursor
}

function matchesAt(bytes, offset, pattern, limit) {
  if (offset < 0 || offset + pattern.length > limit) return false
  return bytes.compare(pattern, 0, pattern.length, offset, offset + pattern.length) === 0
}

// 逐 kind 的文法。每个 parse 返回 `{ coreOffset }` 或 null（文法不匹配 ⇒ unsupported，绝不猜写）。
// 约定：parse 只负责定位 core 区间，状态判定由公共代码比对 clean/patched 字面量完成。
const SITE_KINDS = ['cutoff', 'image-cache', 'draft-sweep', 'draft-ttl']

const SITES = [
  {
    kind: 'cutoff',
    // cutoff 是本 feature 的主承重面：它没打上而报 success，用户会以为会话受保护而实际照删，
    // 属于静默数据丢失。故它缺失即整体 unsupported，其余三个缺失只记 absent 占位。
    essential: true,
    anchor: buf('cleanupPeriodDays??'),
    clean: buf('===0'),
    patched: buf('||!0'),
    // "cleanupPeriodDays??" IDENT ";if(" IDENT <CORE> ")return null;"
    parse(bytes, anchorOffset) {
      const limit = Math.min(bytes.length, anchorOffset + this.anchor.length + 64)
      const afterDefault = skipIdentifier(bytes, anchorOffset + this.anchor.length, limit)
      if (afterDefault === -1 || !matchesAt(bytes, afterDefault, buf(';if('), limit)) return null
      const coreOffset = skipIdentifier(bytes, afterDefault + 4, limit)
      if (coreOffset === -1) return null
      if (!matchesAt(bytes, coreOffset + this.clean.length, buf(')return null;'), limit)) return null
      return { coreOffset }
    },
  },
  {
    kind: 'image-cache',
    essential: false,
    anchor: buf('Cleaned up old image cache: ${'),
    clean: buf('0'),
    patched: buf('1'),
    // 反向："{recursive:!" <CORE> ",force:!0}),w(`" <锚点>
    //
    // 不补 `if(o.name===r)continue` 让它恒真——那个区间含标识符 `r`，吃掉它就无法精确逆向。
    // 改补 rm 的选项：`recursive:!1` 对目录会抛错（实测 bun 报 EFAULT，Node 报 ERR_FS_EISDIR），
    // 被紧邻的 `catch{}` 吞掉，目录存活；`force` 只压制 ENOENT，压不住这个。日志在逗号表达式里
    // 位于 rm 之后，故也不会误报「已清理」。
    parse(bytes, anchorOffset) {
      const tail = buf(',force:!0}),w(`')
      const coreOffset = anchorOffset - tail.length - this.clean.length
      const head = buf('{recursive:!')
      if (coreOffset - head.length < Math.max(0, anchorOffset - 120)) return null
      if (!matchesAt(bytes, coreOffset - head.length, head, bytes.length)) return null
      if (!matchesAt(bytes, coreOffset + this.clean.length, tail, bytes.length)) return null
      return { coreOffset }
    },
  },
  {
    kind: 'draft-sweep',
    essential: false,
    anchor: buf('Vc("job_sweep_drafts"'),
    clean: buf('".draft-"'),
    patched: buf('"/draft-"'),
    // 正向：… ".filter((" IDENT ")=>" IDENT ".startsWith(" <CORE> "))"
    //
    // 补过滤器而不是内层 TTL 判断：内层之外还有一条「文件读不出来就直接 rm」的路径，只补 TTL
    // 挡不住它。`/` 是路径分隔符，readdir 返回的文件名不可能包含它，故 startsWith 恒假。
    parse(bytes, anchorOffset) {
      const limit = Math.min(bytes.length, anchorOffset + GRAMMAR_WINDOW)
      const filter = buf('.filter((')
      const at = bytes.indexOf(filter, anchorOffset)
      if (at === -1 || at >= limit) return null
      const afterFirst = skipIdentifier(bytes, at + filter.length, limit)
      if (afterFirst === -1 || !matchesAt(bytes, afterFirst, buf(')=>'), limit)) return null
      const afterSecond = skipIdentifier(bytes, afterFirst + 3, limit)
      if (afterSecond === -1) return null
      const starts = buf('.startsWith(')
      if (!matchesAt(bytes, afterSecond, starts, limit)) return null
      const coreOffset = afterSecond + starts.length
      if (!matchesAt(bytes, coreOffset + this.clean.length, buf('))'), limit)) return null
      return { coreOffset }
    },
  },
  {
    kind: 'draft-ttl',
    essential: false,
    anchor: buf('Vc("job_sweep_drafts"'),
    clean: buf('Date.now()'),
    patched: buf('(-1/0)/**/'),
    // 反向：";if(" <CORE> "-" IDENT ">" IDENT ")return;return{"
    //
    // 与 draft-sweep 共用锚点：本站点紧接在 `}async function bYo(){return Vc("job_sweep_drafts",`
    // 之前，不到 150 字节。`(-1/0)/**/` 求值为 -Infinity，`-Infinity - ts > 86400000` 对任何数值
    // ts 恒假（ts 为 NaN 时比较同样为 false），于是超龄草稿不再被拒绝恢复。
    parse(bytes, anchorOffset) {
      const head = buf(';if(')
      const from = Math.max(0, anchorOffset - 200)
      const at = bytes.lastIndexOf(head, anchorOffset)
      if (at === -1 || at < from) return null
      const coreOffset = at + head.length
      let cursor = coreOffset + this.clean.length
      if (!matchesAt(bytes, cursor, buf('-'), anchorOffset)) return null
      cursor = skipIdentifier(bytes, cursor + 1, anchorOffset)
      if (cursor === -1 || !matchesAt(bytes, cursor, buf('>'), anchorOffset)) return null
      cursor = skipIdentifier(bytes, cursor + 1, anchorOffset)
      if (cursor === -1 || !matchesAt(bytes, cursor, buf(')return;return{'), anchorOffset)) return null
      return { coreOffset }
    },
  },
]

const ESSENTIAL_KINDS = new Set(SITES.filter((site) => site.essential).map((site) => site.kind))

function siteFor(kind) {
  return SITES.find((site) => site.kind === kind)
}

// 逐窗观测的**原始**站点：不早退、不补 absent 占位、不定序号。窗口化探测必须先跨窗把原始站点
// 并起来再一次性判定缺失——本 feature 的 image-cache 锚点距其余三个约 1.7MB，必然独占一个候选窗，
// 逐窗补 absent 会把真实站点误报成不存在（channels 的 cap-strip 踩过同一个坑）。
function rawRecords(bytes) {
  const records = []
  for (const site of SITES) {
    for (const anchorOffset of findAll(bytes, site.anchor)) {
      const parsed = site.parse(bytes, anchorOffset)
      if (!parsed) {
        // 锚点在、文法不匹配 ⇒ 该版本结构变了，fail-closed。
        records.push({ kind: site.kind, offset: anchorOffset, length: site.anchor.length, state: UNSUPPORTED })
        continue
      }
      const value = bytes.subarray(parsed.coreOffset, parsed.coreOffset + site.clean.length)
      const state = value.equals(site.clean) ? CLEAN : value.equals(site.patched) ? PATCHED : null
      records.push({
        kind: site.kind,
        offset: parsed.coreOffset,
        length: site.clean.length,
        state: state ?? UNSUPPORTED,
      })
    }
  }
  return records.sort((left, right) => left.offset - right.offset || left.kind.localeCompare(right.kind))
}

// 把跨窗合并后的原始站点收敛成与 full detect 同形的 substate 列表。
function aggregateRecords(raw, size) {
  const unique = new Map()
  for (const record of raw) unique.set(`${record.kind}:${record.offset}:${record.length}`, record)
  const sites = [...unique.values()].sort((left, right) => left.offset - right.offset)
  // essential 站点整体缺失 ⇒ 返回空集合，stateOf 会给出 unsupported。
  if (![...ESSENTIAL_KINDS].every((kind) => sites.some((site) => site.kind === kind))) return []
  return SITE_KINDS.flatMap((kind) => {
    const matching = sites.filter((site) => site.kind === kind)
    return matching.length > 0
      ? matching.map((site, index) => ({
        id: `session-gc:${kind}:${index}`,
        offset: site.offset,
        length: site.length,
        state: site.state,
      }))
      // absent 占位不对应任何字节，其 offset 取自输入长度、无语义，不参与 replay 的偏移校验。
      : [{ id: `session-gc:${kind}:absent`, offset: size, length: 0, state: ABSENT }]
  })
}

function records(bytes) {
  return aggregateRecords(rawRecords(bytes), bytes.length)
}

function hasUnknownVariant(bytes) {
  return rawRecords(bytes).some((record) => record.state === UNSUPPORTED)
}

function statusOf(sites) {
  if (sites.some((site) => site.state === UNSUPPORTED)) {
    return { state: UNSUPPORTED, sites: 0, code: 'session_gc_variant_unsupported' }
  }
  const present = sites.filter((site) => site.state !== ABSENT)
  const result = { state: stateOf(present.map((site) => site.state)), sites: present.length }
  if (present.length < SITE_KINDS.length) result.optional = true
  return result
}

function detect(bytes) {
  return statusOf(records(bytes))
}

// 全文件锚点 census（与 source-exec 同手法）。锚点虽在 94-96% 的尾段，但尾窗近似不可用：
// agent-model 的 16MB 尾窗曾因够不到 93% 的锚点而误判 unsupported。census 只需几次全文件
// Buffer.indexOf（走 mmap，几十毫秒），比回落整读（268MB 的 latin1 解码每次约 200ms）便宜。
function censusAnchors(reader, size) {
  const anchors = []
  const patterns = [...new Set(SITES.map((site) => site.anchor.toString('latin1')))].map(buf)
  const overlap = Math.max(...patterns.map((pattern) => pattern.length)) - 1
  for (let start = 0; start < size; start += CENSUS_CHUNK - overlap) {
    const end = Math.min(size, start + CENSUS_CHUNK)
    const chunk = reader.slice(start, end - start)
    for (const pattern of patterns) {
      for (const offset of findAll(chunk, pattern)) anchors.push(start + offset)
    }
    if (end === size) break
  }
  return [...new Set(anchors)].sort((left, right) => left - right)
}

function mergeRanges(ranges) {
  const merged = []
  for (const [start, end] of [...ranges].sort((left, right) => left[0] - right[0])) {
    const previous = merged.at(-1)
    if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end)
    else merged.push([start, end])
  }
  return merged
}

function probeWindows(readerOrSize) {
  const size = typeof readerOrSize === 'number' ? readerOrSize : readerOrSize?.size
  if (!Number.isSafeInteger(size) || size < 0) throw new TypeError('size must be a non-negative safe integer')
  // 只给了 size（没有 reader）就无法 census，退回整窗——由调用方保证完整性。
  if (typeof readerOrSize?.slice !== 'function' || size === 0) return [[0, size]]
  const anchorLength = Math.max(...SITES.map((site) => site.anchor.length))
  const windows = censusAnchors(readerOrSize, size).map((anchor) => [
    // 锚点两侧都要留出文法窗：image-cache 与 draft-ttl 是**反向**解析的。
    Math.max(0, anchor - PROBE_WINDOW - GRAMMAR_WINDOW),
    Math.min(size, anchor + anchorLength + GRAMMAR_WINDOW + PROBE_WINDOW),
  ])
  return windows.length > 0 ? mergeRanges(windows) : [[0, size]]
}

function detectWindows(windows) {
  const normalized = normalizeWindows(windows)
  const raw = normalized.flatMap((window) => rawRecords(window.bytes).map((record) => ({
    ...record,
    offset: record.offset + window.offset,
  })))
  const size = normalized.reduce((end, window) => Math.max(end, window.offset + window.bytes.length), 0)
  const sites = aggregateRecords(raw, size)
  const status = statusOf(sites)
  return { ...status, sites: sites.filter((site) => site.state !== ABSENT).map((site) => site.offset) }
}

function transform(bytes, from, to, options) {
  if (hasUnknownVariant(bytes)) {
    const error = new Error('session_gc_variant_unsupported: unaudited retention guard')
    error.code = 'session_gc_variant_unsupported'
    throw error
  }
  const output = writable(bytes, options)
  let edits = 0
  for (const record of rawRecords(output)) {
    if (record.state !== from) continue
    const site = siteFor(record.kind)
    ;(to === PATCHED ? site.patched : site.clean).copy(output, record.offset)
    edits++
  }
  return { bytes: output, edits }
}

function replaySubstates(bytes, desired, options) {
  if (hasUnknownVariant(bytes)) throw substateError('session-gc baseline contains an unaudited guard')
  const output = writable(bytes, options)
  const current = records(output)
  validateReplay(current, desired, { allowAbsent: true })
  let edits = 0
  for (let index = 0; index < current.length; index++) {
    if (current[index].state === ABSENT) continue
    const site = siteFor(current[index].id.split(':')[1])
    ;(desired[index].state === PATCHED ? site.patched : site.clean).copy(output, current[index].offset)
    if (current[index].state !== desired[index].state) edits++
  }
  return { bytes: output, edits }
}

export const sessionGcFeature = new Feature({
  name: 'session-gc',
  title: 'Session data retention',
  description: 'Disable every automatic expiry of session data: the retention cutoff, the image cache purge, the draft sweep, and the draft read TTL.',
  requires: [],
  reversible: true,
  detect,
  probe_windows: probeWindows,
  detect_windows: detectWindows,
  observe_substates: records,
  observe_raw_sites: rawRecords,
  aggregate_raw_sites: aggregateRecords,
  replay_substates: replaySubstates,
  apply: (bytes, options) => transform(bytes, CLEAN, PATCHED, options),
  reverse: (bytes, options) => transform(bytes, PATCHED, CLEAN, options),
})
