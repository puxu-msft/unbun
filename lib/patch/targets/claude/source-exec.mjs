import { Feature } from '../../core/feature.mjs'
import {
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

const PREFIX = Buffer.from('// @bun ', 'latin1')
const CLEAN_TAG = Buffer.from(' @bytecode', 'latin1')
const PATCHED_TAG = Buffer.from(' @source__', 'latin1')
const PROBE_WINDOW = 8_000
const CENSUS_CHUNK = 32 * 1024 * 1024

// ── Module-graph bytecode records ────────────────────────────────────────────────────────────
//
// 为什么 tag 翻转不够（2026-11-04 实测，Claude 2.1.314–2.1.318，内嵌 Bun v1.4.4）：Bun 编译期把每个模块源码的 WTF hash 预算进表（`HAS_SOURCE_HASHES`），从 bytecode 启动时不再读源码算 hash，所以改源码不会让 bytecode 失效；`// @bun @bytecode` → `@source__` 的翻转同样没有任何运行时效果。临时副本 oracle：只改源码、改源码加翻 2859 处 tag，`--version` 与 `--help` 都仍输出原文；把记录的 bytecode length 置 0 后改动立即生效。
// Bun 只在 `record.bytecode.length > 0` 时使用 bytecode（`StandaloneModuleGraph::from_bytes`），所以 v2 的开关就是这个 u32 字段。
//
// 可逆性来自 linked payload 的序列化规则（`HAS_LINKED_BYTECODE_PAYLOAD`）：所有模块共用一段 payload，记录写成 `offset = payload.offset + entry`、`length = payload.length - entry`，因此 clean length 恒等于 `payload_end - offset`，置 0 后可以精确算回。
// 没有 linked payload 的布局里 length 是各自的精确长度，置 0 即丢失信息——这种布局按未审计处理，绝不写入。
const TRAILER = Buffer.from('\n---- Bun! ----\n', 'latin1')
const OFFSETS_SIZE = 32
const RECORD_SIZE = 52
const RECORD_BYTECODE_LENGTH = 28
const RECORD_BYTECODE_OFFSET = 24
const RECORD_ORIGIN_LENGTH = 44
const REGION_COUNT = 6
// 可选记录紧跟模块表、按 Flags 位序链式排列（`to_bytes` 写、`from_bytes` 读）。bit 0–4 与 bit 10（`CROSS_COMPILED_BYTECODE`）是纯布尔标志、无附加记录；只走到 linked payload 为止，更高位的记录排在它后面，不影响这里。
const FLAG_SOURCE_HASHES = 1 << 5
const FLAG_BUILTIN_BYTECODE = 1 << 6
const FLAG_BYTECODE_STRING_TABLE = 1 << 7
const FLAG_STARTUP_MODULE_COUNT = 1 << 8
const FLAG_MODULE_INFO_STRING_TABLE = 1 << 9
const FLAG_PRELINKED_MODULE_GRAPH = 1 << 11
const FLAG_RUNTIME_OPTIONS = 1 << 12
const FLAG_LINKED_BYTECODE_PAYLOAD = 1 << 13
const FLAG_COMPILED_PROGRAM = 1 << 14

export const SOURCE_EXEC_SITES = Object.freeze([
  Object.freeze({ kind: 'tag', essential: true }),
  // 非 essential 只为容纳「根本没有 Bun trailer」的输入（合成语料、非 SFX）。只要 trailer 在，记录解析失败或布局未审计都 fail closed 成 unsupported，不会退化成「只剩 tag」。
  Object.freeze({ kind: 'bytecode', essential: false }),
])

// `unsupported` 必须带 reason code。`details` 是 `status --json` 里唯一回答「为什么」的字段，
// 而站点集合为空（锚点一个都没找到）恰恰是**最常见**的那种 unsupported——新版 Claude 结构变了。
// 空数组会让消费方拿不到任何可编程的原因。已由 status.schema.json 的条件约束锁住：
// `state === 'unsupported'` 时 `details` 必须非空，任一侧退化会直接打红。
const UNSUPPORTED_CODE = 'source_exec_variant_unsupported'
const GRAPH_UNPARSABLE = 'source_exec_module_graph_unparsable'
const LAYOUT_UNAUDITED = 'source_exec_bytecode_layout_unaudited'
const RECORD_UNAUDITED = 'source_exec_bytecode_record_unaudited'

function locateTags(bytes, baseOffset = 0) {
  const sites = []
  for (const prefixOffset of findAll(bytes, PREFIX)) {
    const localOffset = prefixOffset + PREFIX.length - 1
    const value = bytes.subarray(localOffset, localOffset + CLEAN_TAG.length)
    const state = value.equals(CLEAN_TAG) ? CLEAN : value.equals(PATCHED_TAG) ? PATCHED : null
    if (state) sites.push({ kind: 'tag', offset: baseOffset + localOffset, localOffset, length: CLEAN_TAG.length, state })
  }
  return sites
}

// 在一段字节里解析最后一个 trailer 之前的模块图。返回 null 表示这段字节里没有 trailer。
//
// `incomplete` 只在窗口视角下出现：结构的一部分落在窗口起点之前。它不是格式错误，聚合时若别的窗口完整看到了同一个 trailer 就以那份为准；整个文件视角下不可能出现（起点在 0 之前即 graph base 越界，报 unparsable）。
function locateGraph(bytes, baseOffset = 0) {
  const trailer = bytes.lastIndexOf(TRAILER)
  if (trailer === -1) return null
  const trailerEnd = baseOffset + trailer + TRAILER.length
  const failure = (code, start, incomplete = false) => ({
    trailer: baseOffset + trailer,
    span: [Math.max(0, start), trailerEnd],
    code,
    incomplete,
    sites: [],
  })
  const header = trailer - OFFSETS_SIZE
  if (header < 0) return failure(GRAPH_UNPARSABLE, baseOffset, baseOffset > 0)
  const byteCountBig = bytes.readBigUInt64LE(header)
  const modulesOffset = bytes.readUInt32LE(header + 8)
  const modulesLength = bytes.readUInt32LE(header + 12)
  const entryPoint = bytes.readUInt32LE(header + 16)
  const flags = bytes.readUInt32LE(header + 28)
  const headerStart = baseOffset + header
  if (byteCountBig > BigInt(headerStart)) return failure(GRAPH_UNPARSABLE, headerStart)
  const byteCount = Number(byteCountBig)
  const graphBase = header - byteCount
  if (modulesLength === 0 || modulesLength % RECORD_SIZE !== 0 || modulesOffset + modulesLength > byteCount) {
    return failure(GRAPH_UNPARSABLE, headerStart)
  }
  const count = modulesLength / RECORD_SIZE
  if (entryPoint >= count) return failure(GRAPH_UNPARSABLE, headerStart)
  const recordsStart = graphBase + modulesOffset
  if (recordsStart < 0) return failure(GRAPH_UNPARSABLE, headerStart, true)
  const span = [baseOffset + recordsStart, trailerEnd]
  const fail = (code) => ({ trailer: baseOffset + trailer, span, code, incomplete: false, sites: [] })
  // Bun AOT（HAS_COMPILED_PROGRAM / BUNAOT01）不含可切换回源码执行的字节码记录，绝不能因引擎区残留 tag 而误报 clean。
  if (flags & FLAG_COMPILED_PROGRAM) return fail(LAYOUT_UNAUDITED)
  const u32 = (relative) => bytes.readUInt32LE(graphBase + relative)

  let at = modulesOffset + modulesLength
  const need = (size) => at + size <= byteCount
  if (flags & FLAG_SOURCE_HASHES) {
    if (!need(count * 4)) return fail(GRAPH_UNPARSABLE)
    at += count * 4
  }
  if (flags & FLAG_BUILTIN_BYTECODE) {
    if (!need(4)) return fail(GRAPH_UNPARSABLE)
    const builtins = u32(at)
    at += 4
    if (!need(builtins * 12)) return fail(GRAPH_UNPARSABLE)
    at += builtins * 12
  }
  for (const [flag, size] of [[FLAG_BYTECODE_STRING_TABLE, 8], [FLAG_STARTUP_MODULE_COUNT, 4], [FLAG_MODULE_INFO_STRING_TABLE, 8]]) {
    if (!(flags & flag)) continue
    if (!need(size)) return fail(GRAPH_UNPARSABLE)
    at += size
  }
  if (flags & FLAG_PRELINKED_MODULE_GRAPH) {
    if (!need(12)) return fail(GRAPH_UNPARSABLE)
    const files = u32(at + 8)
    at += 12
    if (files > count || !need(files * 4)) return fail(GRAPH_UNPARSABLE)
    at += files * 4
  }
  if (flags & FLAG_RUNTIME_OPTIONS) {
    if (!need(8)) return fail(GRAPH_UNPARSABLE)
    at += 8
  }
  let payload = null
  if (flags & FLAG_LINKED_BYTECODE_PAYLOAD) {
    if (!need(8 + REGION_COUNT * 4)) return fail(GRAPH_UNPARSABLE)
    const offset = u32(at)
    const length = u32(at + 4)
    const ends = Array.from({ length: REGION_COUNT }, (_, index) => u32(at + 8 + index * 4))
    // 与 Bun 自己的校验一致：payload 在图内、region ends 单调、末项等于 payload 长度。Bun 对不合格的 payload 视为「被编辑过的可执行文件」并整体停用 bytecode；我们无法据此还原，所以拒绝。
    const sorted = ends.every((end, index) => index === 0 || ends[index - 1] <= end)
    if (!(length > 0 && offset + length <= byteCount && sorted && ends[REGION_COUNT - 1] === length)) {
      return fail(LAYOUT_UNAUDITED)
    }
    payload = { offset, length }
  }

  const sites = []
  for (let index = 0; index < count; index++) {
    const record = recordsStart + index * RECORD_SIZE
    const bytecodeLength = bytes.readUInt32LE(record + RECORD_BYTECODE_LENGTH)
    if (bytes.readUInt32LE(record + RECORD_ORIGIN_LENGTH) === 0) {
      if (bytecodeLength !== 0) return fail(RECORD_UNAUDITED)
      continue
    }
    if (!payload) return fail(LAYOUT_UNAUDITED)
    const bytecodeOffset = bytes.readUInt32LE(record + RECORD_BYTECODE_OFFSET)
    const entry = bytecodeOffset - payload.offset
    if (entry < 0 || entry >= payload.length) return fail(RECORD_UNAUDITED)
    const cleanValue = payload.length - entry
    const state = bytecodeLength === cleanValue ? CLEAN : bytecodeLength === 0 ? PATCHED : null
    if (!state) return fail(RECORD_UNAUDITED)
    const localOffset = record + RECORD_BYTECODE_LENGTH
    sites.push({ kind: 'bytecode', offset: baseOffset + localOffset, localOffset, length: 4, state, cleanValue })
  }
  return { trailer: baseOffset + trailer, span, code: null, incomplete: false, sites }
}

// 多个窗口可能各自看到 trailer：取最靠后的那个，并优先采用完整看到它的那一份。
function chooseGraph(graphs) {
  let chosen = null
  for (const graph of graphs) {
    if (!graph) continue
    if (!chosen || graph.trailer > chosen.trailer || (graph.trailer === chosen.trailer && chosen.incomplete && !graph.incomplete)) chosen = graph
  }
  return chosen
}

function substates(tags, graph) {
  const sortedTags = [...tags].sort((left, right) => left.offset - right.offset)
  const records = sortedTags.map((site, index) => ({ id: `source-exec:tag:${index}`, offset: site.offset, length: site.length, state: site.state }))
  if (graph && !graph.code) {
    graph.sites.forEach((site, index) => {
      records.push({ id: `source-exec:bytecode:${index}`, offset: site.offset, length: site.length, state: site.state })
    })
  }
  return records
}

function statusOf(tags, graph, sitesValue) {
  if (graph?.code) return { state: UNSUPPORTED, sites: sitesValue(tags), code: graph.code }
  const sites = [...tags, ...(graph?.sites ?? [])]
  // tag 是 essential：没有任何 tag 即为未知文法，哪怕记录层面能解析。
  if (tags.length === 0) return { state: UNSUPPORTED, sites: sitesValue(sites), code: UNSUPPORTED_CODE }
  return { state: stateOf(sites.map((site) => site.state)), sites: sitesValue(sites) }
}

function analyze(bytes) {
  return { tags: locateTags(bytes), graph: locateGraph(bytes) }
}

function records(bytes) {
  const { tags, graph } = analyze(bytes)
  return substates(tags, graph)
}

function detect(bytes) {
  const { tags, graph } = analyze(bytes)
  return statusOf(tags, graph, (sites) => sites.length)
}

// 逐窗原始观测：tag、bytecode 站点，外加一条 graph 哨兵。哨兵从记录表起点覆盖到 trailer 末尾，让候选窗必然把整个结构装进同一个窗里——bytecode 站点只有在同一窗里看得到 Offsets 头与可选记录链时才能判定，按 ±8,000 切出来的候选窗会把它们拆散。
// 哨兵不会成为对外 substate：`aggregateRawSites` 只投影 tag 与 bytecode 两类。
function rawSites(bytes, baseOffset = 0) {
  const tags = locateTags(bytes)
  const graph = locateGraph(bytes, baseOffset)
  const raw = tags.map(({ kind, offset, length, state }) => ({ kind, offset, length, state }))
  if (graph) {
    raw.push({
      kind: 'graph',
      // 返回相对本窗的本地偏移，由 probe 统一加上 window.offset；locateGraph 仍吃真实 baseOffset，确保窗口起点大于 0 时 `byteCount <= baseOffset + header` 成立。
      offset: graph.span[0] - baseOffset,
      length: graph.span[1] - graph.span[0],
      state: graph.code ? 'unparsable' : 'parsed',
      // 嵌套位置一律存成相对哨兵起点的差值：probe 只会平移外层 `offset`，绝对值存进来就会停在窗口坐标里。
      trailerDelta: graph.trailer - graph.span[0],
      code: graph.code,
      incomplete: graph.incomplete,
      sites: graph.sites.map(({ offset, length, state }) => ({ delta: offset - graph.span[0], length, state })),
    })
  }
  return raw
}

function graphFromRaw(record) {
  return {
    trailer: record.offset + record.trailerDelta,
    code: record.code,
    incomplete: record.incomplete,
    sites: record.sites.map(({ delta, length, state }) => ({ offset: record.offset + delta, length, state })),
  }
}

function aggregateRawSites(raw) {
  const tags = new Map()
  const graphs = []
  for (const record of raw) {
    if (record.kind === 'tag') tags.set(record.offset, record)
    else if (record.kind === 'graph') graphs.push(graphFromRaw(record))
  }
  return substates([...tags.values()], resolveGraph(graphs))
}

function resolveGraph(graphs) {
  const chosen = chooseGraph(graphs)
  if (chosen?.incomplete) return { ...chosen, code: GRAPH_UNPARSABLE, sites: [] }
  return chosen
}

// 全文件锚点 census：对每个 `// @bun` 命中开一个 ±8,000 的小窗，同一趟顺带找最后一个 Bun trailer，再给整段模块图结构开一个窗。
//
// 旧实现只扫首尾各 32,000,000 bytes，中段的标记会被**静默漏掉**——而 candidatesComplete 只检查
// 候选是否跨越 discovery 边界、不检查「有没有从未扫过的区域」，所以连 fail-closed 回落都不会
// 触发，直接违反「不允许返回较少站点的快速近似」。census 反而更省：`Buffer.indexOf` 走 mmap
// 只需几十毫秒，而回落整读要对 268MB 做 `toString('latin1')`（每次约 200ms）。
function probeWindows(readerOrSize) {
  const size = typeof readerOrSize === 'number' ? readerOrSize : readerOrSize?.size
  if (!Number.isSafeInteger(size) || size < 0) throw new TypeError('size must be a non-negative safe integer')
  // 只给了 size（没有 reader）就无法 census，退回整窗——由调用方保证完整性。
  if (typeof readerOrSize?.slice !== 'function' || size === 0) return [[0, size]]
  const { anchors, trailer } = census(readerOrSize, size)
  const windows = anchors.map((anchor) => [
    Math.max(0, anchor - PROBE_WINDOW),
    Math.min(size, anchor + PREFIX.length + CLEAN_TAG.length + PROBE_WINDOW),
  ])
  if (trailer !== -1) windows.push(graphWindow(readerOrSize, size, trailer))
  return windows.length > 0 ? mergeRanges(windows) : [[0, size]]
}

// 结构窗：记录表起点到 trailer 末尾，两侧再各留一个探测半径，使 probe 按哨兵生成的候选窗完整落在 discovery 窗内。Offsets 头读不出合理起点时只开 trailer 附近的窗，由 detect 报 unparsable。
function graphWindow(reader, size, trailer) {
  const end = Math.min(size, trailer + TRAILER.length + PROBE_WINDOW)
  const header = trailer - OFFSETS_SIZE
  if (header < 0) return [Math.max(0, trailer - PROBE_WINDOW), end]
  const head = reader.slice(header, OFFSETS_SIZE)
  const byteCount = head.readBigUInt64LE(0)
  const modulesOffset = head.readUInt32LE(8)
  if (byteCount > BigInt(header)) return [Math.max(0, header - PROBE_WINDOW), end]
  const recordsStart = header - Number(byteCount) + modulesOffset
  const start = recordsStart <= header ? recordsStart : header
  return [Math.max(0, start - PROBE_WINDOW), end]
}

// 分块扫描，块间重叠取两个锚点中较长者减一，避免锚点恰好跨块边界被漏掉；重叠区内的重复命中用集合去重。
function census(reader, size) {
  const anchors = new Set()
  let trailer = -1
  const overlap = Math.max(PREFIX.length, TRAILER.length) - 1
  for (let start = 0; start < size; start += CENSUS_CHUNK - overlap) {
    const end = Math.min(size, start + CENSUS_CHUNK)
    const chunk = reader.slice(start, end - start)
    for (const offset of findAll(chunk, PREFIX)) anchors.add(start + offset)
    const hit = chunk.lastIndexOf(TRAILER)
    if (hit !== -1) trailer = Math.max(trailer, start + hit)
    if (end === size) break
  }
  return { anchors: [...anchors].sort((left, right) => left - right), trailer }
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

function detectWindows(windows) {
  const tags = new Map()
  const graphs = []
  for (const window of normalizeWindows(windows)) {
    for (const site of locateTags(window.bytes, window.offset)) tags.set(site.offset, site)
    graphs.push(locateGraph(window.bytes, window.offset))
  }
  const sortedTags = [...tags.values()].sort((left, right) => left.offset - right.offset)
  return statusOf(sortedTags, resolveGraph(graphs), (sites) => sites.map((site) => site.offset))
}

function writeSite(output, site, state) {
  if (site.kind === 'tag') {
    ;(state === PATCHED ? PATCHED_TAG : CLEAN_TAG).copy(output, site.localOffset)
    return
  }
  output.writeUInt32LE(state === PATCHED ? 0 : site.cleanValue, site.localOffset)
}

function writableAnalysis(bytes, options) {
  const output = writable(bytes, options)
  const { tags, graph } = analyze(output)
  if (graph?.code) throw substateError(`module graph is not auditable (${graph.code})`)
  if (tags.length === 0 && (graph?.sites?.length ?? 0) > 0) {
    throw substateError(`essential tag is absent (${UNSUPPORTED_CODE})`)
  }
  return { output, tags, graph }
}

function transform(bytes, from, to, options) {
  const { output, tags, graph } = writableAnalysis(bytes, options)
  let edits = 0
  for (const site of [...tags, ...(graph?.sites ?? [])]) {
    if (site.state !== from) continue
    writeSite(output, site, to)
    edits++
  }
  return { bytes: output, edits }
}

function replaySubstates(bytes, desired, options) {
  const { output, tags, graph } = writableAnalysis(bytes, options)
  const current = substates(tags, graph)
  validateReplay(current, desired)
  const sites = [...[...tags].sort((left, right) => left.offset - right.offset), ...(graph?.sites ?? [])]
  let edits = 0
  for (let index = 0; index < current.length; index++) {
    writeSite(output, sites[index], desired[index].state)
    if (current[index].state !== desired[index].state) edits++
  }
  return { bytes: output, edits }
}

export const sourceExecFeature = new Feature({
  name: 'source-exec',
  title: 'Source execution',
  description: 'Make Bun execute the embedded JavaScript source instead of precompiled bytecode, so source-level patches take effect.',
  requires: [],
  reversible: true,
  semantics_version: 2,
  sites: SOURCE_EXEC_SITES,
  detect,
  probe_windows: probeWindows,
  detect_windows: detectWindows,
  observe_substates: records,
  observe_raw_sites: rawSites,
  aggregate_raw_sites: aggregateRawSites,
  replay_substates: replaySubstates,
  apply: (bytes, options) => transform(bytes, CLEAN, PATCHED, options),
  reverse: (bytes, options) => transform(bytes, PATCHED, CLEAN, options),
})
