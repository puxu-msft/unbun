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

// 「锚点 + 文法 + 等长 core 替换」这套站点机制被多个 feature 共用（session-gc、draft-retention）。
// 抽成工厂而不是复制两份：两份会漂移，而其中一份漂移了没人会发现——站点机制的失效模式是
// 静默的（报 clean 而实际没打上），不是崩溃。
//
// 每个站点声明：
//   kind      —— substate identity 的中段，`<feature>:<kind>:<index>`
//   anchor    —— **语义**锚点（字符串字面量、settings 键名之类），跨 build 稳定
//   clean     —— 未补丁时该 core 区间的字节
//   patched   —— 补丁后的字节，**必须与 clean 等长且不相等**
//   essential —— 缺失时是否让整个 feature unsupported   parse     —— 从一个锚点命中出发定位 core 区间，返回 `{ coreOffset }` 或 null
//
// 可逆性的真正不变量是：**clean 与 patched 都是定长字节常量且等长**。工厂在构造时校验等长；
// 常量性由它们是描述符里的字面量保证。满足这两条，`reverse()` 就是一次常量回写，必然精确。
//
// 曾经想再加一条「替换区间不得含 minified 标识符」的机械闸门，**已撤掉**：它的谓词是一个字符
// 类正则，判定不了「这几个字节是标识符还是字符串字面量的内容」——`".draft-"` 当场被误报。
// 而且那条约束本身也不必要：把 `===r` 这种含标识符的串写死成 clean 常量并不会破坏可逆性，
// 只会在 minifier 改名的版本上落到 UNSUPPORTED，由 fail-closed 兜住。真正**不安全**的是变长
// 匹配 + 空格补齐那种写法（patched 里读不出原名），而它已被等长常量这条挡在门外。
//
// 留下的判据是行为性的而非语法性的：每个 feature 的用例必须断言 `reverse(apply(x))` 与 `x`
// **逐字节**相等，而不是「状态相同」。
const GRAMMAR_WINDOW = 400
const PROBE_WINDOW = 8_000
const CENSUS_CHUNK = 32 * 1024 * 1024

export function buf(text) {
  return Buffer.from(text, 'latin1')
}

export function isIdentifierStart(byte) {
  return (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a) || byte === 0x5f || byte === 0x24
}

export function isIdentifierPart(byte) {
  return isIdentifierStart(byte) || (byte >= 0x30 && byte <= 0x39)
}

// 返回标识符结束后的下一个偏移；起始字节不合法或长度为 0 时返回 -1。
export function skipIdentifier(bytes, offset, limit) {
  if (offset >= limit || !isIdentifierStart(bytes[offset])) return -1
  let cursor = offset + 1
  while (cursor < limit && isIdentifierPart(bytes[cursor])) cursor++
  return cursor
}

export function matchesAt(bytes, offset, pattern, limit) {
  if (offset < 0 || offset + pattern.length > limit) return false
  return bytes.compare(pattern, 0, pattern.length, offset, offset + pattern.length) === 0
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

export function createSiteFeature({ name, title, description, requires = [], sites }) {
  if (!Array.isArray(sites) || sites.length === 0) throw new TypeError('a site feature needs at least one site')
  for (const site of sites) {
    if (site.clean.length !== site.patched.length) {
      throw new TypeError(`site ${site.kind} clean/patched must be equal length`)
    }
    if (site.clean.equals(site.patched)) {
      // 等长的一种退化满足方式是两者相同——那样 apply 什么也不做，而 detect 会把 patched
      // 与 clean 判成同一个状态，整个 feature 静默失效。
      throw new TypeError(`site ${site.kind} clean/patched must differ`)
    }
  }

  const siteKinds = sites.map((site) => site.kind)
  const essentialKinds = new Set(sites.filter((site) => site.essential).map((site) => site.kind))
  const unsupportedCode = `${name.replace(/-/g, '_')}_variant_unsupported`
  const byKind = new Map(sites.map((site) => [site.kind, site]))

  // 逐窗观测的**原始**站点：不早退、不补 absent 占位、不定序号。窗口化探测必须先跨窗把原始站点并起来再一次性判定缺失——站点可能相距很远而各自独占一个候选窗，逐窗补 absent 会把真实站点误报成不存在。
  function rawRecords(bytes) {
    const records = []
    for (const site of sites) {
      for (const anchorOffset of findAll(bytes, site.anchor)) {
        const parsed = site.parse(bytes, anchorOffset)
        if (!parsed) {
          // 锚点在、文法不匹配 ⇒ 该版本结构变了，fail-closed。
          records.push({ kind: site.kind, offset: anchorOffset, length: site.anchor.length, state: UNSUPPORTED })
          continue
        }
        const clean = parsed.clean ?? site.clean
        const patched = parsed.patched ?? site.patched
        if (!Buffer.isBuffer(clean) || !Buffer.isBuffer(patched) || clean.length !== patched.length || clean.equals(patched)) {
          records.push({ kind: site.kind, offset: parsed.coreOffset, length: 0, state: UNSUPPORTED })
          continue
        }
        const value = bytes.subarray(parsed.coreOffset, parsed.coreOffset + clean.length)
        const state = value.equals(clean) ? CLEAN : value.equals(patched) ? PATCHED : null
        records.push({
          kind: site.kind,
          offset: parsed.coreOffset,
          length: clean.length,
          state: state ?? UNSUPPORTED,
          clean,
          patched,
        })
      }
    }
    return records.sort((left, right) => left.offset - right.offset || left.kind.localeCompare(right.kind))
  }

  // `essential` 是参数而非闭包常量：它同时是**测试缝**。若把 absent 分支写死成不可达，它就成了
  // 无法验证的死代码，而将来某个 variant 一旦把某站点标回非 essential，那段从未被测过的代码
  // 会立刻承重。
  function aggregateRecords(raw, size, essential = essentialKinds) {
    const unique = new Map()
    for (const record of raw) unique.set(`${record.kind}:${record.offset}:${record.length}`, record)
    const present = [...unique.values()].sort((left, right) => left.offset - right.offset)
    if (![...essential].every((kind) => present.some((site) => site.kind === kind))) return []
    return siteKinds.flatMap((kind) => {
      const matching = present.filter((site) => site.kind === kind)
      return matching.length > 0
        ? matching.map((site, index) => ({
          id: `${name}:${kind}:${index}`,
          offset: site.offset,
          length: site.length,
          state: site.state,
        }))
        // absent 占位不对应任何字节，其 offset 取自输入长度、无语义，不参与 replay 的偏移校验。
        : [{ id: `${name}:${kind}:absent`, offset: size, length: 0, state: ABSENT }]
    })
  }

  const records = (bytes) => aggregateRecords(rawRecords(bytes), bytes.length)

  // 写任何字节**之前**的统一守卫：必须按聚合后的整体状态判，不能只看「有没有解析失败的站点」。
  //
  // 初版只查 `rawRecords().some(UNSUPPORTED)`——那漏掉了「essential 站点**整体缺失**」这一半：
  // 缺失时压根不产生 record，于是守卫放行，随后照常遍历并改掉其余站点的字节。实测（2026-08-04）
  // 一个只含 image-cache、缺 cutoff 的输入：`detect()` 报 unsupported，而 `apply()` 不抛错、
  // edits=1、字节被改、改完仍是 unsupported。**Python 镜像同一输入会抛错**，双实现已分歧。
  //
  // 上游 transaction 路径确实还有 `assertResult()` 兜底、不会写盘，但那是**别人的**闸门；
  // `Feature.apply()` 自身声明的 fail-closed 契约是它自己的责任，而 `mutate:true` 调用会在
  // 任何上游闸门看到它之前就地留下半改的字节。
  function assertSupported(bytes) {
    const status = statusOf(records(bytes))
    if (status.state !== UNSUPPORTED) return
    const error = new Error(`${unsupportedCode}: refusing to write to an unsupported variant`)
    error.code = unsupportedCode
    throw error
  }

  function statusOf(observed) {
    // 空集合 = essential 站点整体缺失。这条**必须**也带 reason code。
    //
    // 初版漏了它：`aggregateRecords` 在 essential 缺失时返回 `[]`，于是 `observed.some(...)`
    // 为假，落到 `stateOf([])` 得到 `{state:'unsupported', sites:0}` 而**没有 code**。而
    // `details` 是 `unbun cc status --json` 里唯一说明「为什么 unsupported」的字段，消费方在
    // **最常见**的那种 unsupported（新版结构变了、锚点找不到）上拿不到任何可编程的原因。
    //
    // Python 镜像显式覆盖了这一支，所以两侧在公开 JSON 契约上真实分歧。差分测试本来抓到了
    // 它——随后被一条新加的归一化盖住，从「抓到了 bug」退化成「绿」。那条归一化已删。
    if (observed.length === 0 || observed.some((site) => site.state === UNSUPPORTED)) {
      return { state: UNSUPPORTED, sites: 0, code: unsupportedCode }
    }
    const present = observed.filter((site) => site.state !== ABSENT)
    const result = { state: stateOf(present.map((site) => site.state)), sites: present.length }
    if (present.length < siteKinds.length) result.optional = true
    return result
  }

  // 全文件锚点 census。锚点虽在尾段，但尾窗近似不可用：agent-model 的 16MB 尾窗曾因够不到
  // 93% 的锚点而误判 unsupported。census 只需几次全文件 Buffer.indexOf（走 mmap，几十毫秒），
  // 比回落整读便宜。
  function censusAnchors(reader, size) {
    const anchors = []
    const patterns = [...new Set(sites.map((site) => site.anchor.toString('latin1')))].map(buf)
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

  function probeWindows(readerOrSize) {
    const size = typeof readerOrSize === 'number' ? readerOrSize : readerOrSize?.size
    if (!Number.isSafeInteger(size) || size < 0) throw new TypeError('size must be a non-negative safe integer')
    // 只给了 size（没有 reader）就无法 census，退回整窗——由调用方保证完整性。
    if (typeof readerOrSize?.slice !== 'function' || size === 0) return [[0, size]]
    const anchorLength = Math.max(...sites.map((site) => site.anchor.length))
    const windows = censusAnchors(readerOrSize, size).map((anchor) => [
      // 锚点两侧都要留出文法窗：有些站点是**反向**解析的。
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
    const observed = aggregateRecords(raw, size)
    const status = statusOf(observed)
    return { ...status, sites: observed.filter((site) => site.state !== ABSENT).map((site) => site.offset) }
  }

  function transform(bytes, from, to, options) {
    assertSupported(bytes)
    const output = writable(bytes, options)
    let edits = 0
    for (const record of rawRecords(output)) {
      if (record.state !== from) continue
      const site = byKind.get(record.kind)
      ;(to === PATCHED ? record.patched ?? site.patched : record.clean ?? site.clean).copy(output, record.offset)
      edits++
    }
    return { bytes: output, edits }
  }

  function replaySubstates(bytes, desired, options) {
    // **不**在这里调 assertSupported。replay 与 apply 是两件事：
    //
    //   apply  —— 主动写字节。目标 unsupported 时写下去毫无意义且会留下半改的状态，必须拒。
    //   replay —— 把观测到的 substate 集合原样重放。站点整体不存在时观测集合为空，重放就是
    //             一次无操作，这是**合法**的：一个 2.1.175 时代的二进制本来就没有这两个
    //             feature 的站点，它照样该能建立 lineage。
    //
    // 初版把守卫也加到了这里，结果历史 golden 直接建不出 baseline
    // （`baseline_stale_build: feature substates cannot be exactly replayed`）。
    // 「空集合重放」与「desired 与 current 对不上」的区分由 validateReplay 承担——它要求两侧
    // 等长且 identity 逐项相等，空对空通过，非空对空报错。那才是这里该有的判据。
    const output = writable(bytes, options)
    const current = records(output)
    validateReplay(current, desired, { allowAbsent: true })
    let edits = 0
    for (let index = 0; index < current.length; index++) {
      if (current[index].state === ABSENT) continue
      const currentRecord = rawRecords(output).find((record) => record.offset === current[index].offset && record.length === current[index].length)
      const site = byKind.get(current[index].id.slice(name.length + 1).replace(/:\d+$/, ''))
      ;(desired[index].state === PATCHED ? currentRecord?.patched ?? site.patched : currentRecord?.clean ?? site.clean).copy(output, current[index].offset)
      if (current[index].state !== desired[index].state) edits++
    }
    return { bytes: output, edits }
  }

  const feature = new Feature({
    name,
    title,
    description,
    requires,
    reversible: true,
    sites,
    detect: (bytes) => statusOf(records(bytes)),
    probe_windows: probeWindows,
    detect_windows: detectWindows,
    observe_substates: records,
    observe_raw_sites: rawRecords,
    aggregate_raw_sites: aggregateRecords,
    replay_substates: replaySubstates,
    apply: (bytes, options) => transform(bytes, CLEAN, PATCHED, options),
    reverse: (bytes, options) => transform(bytes, PATCHED, CLEAN, options),
  })

  // 测试缝：让用例能在不改生产配置的前提下演练 absent 分支。
  return { feature, __testing: { siteKinds, essentialKinds, aggregateRecords } }
}
