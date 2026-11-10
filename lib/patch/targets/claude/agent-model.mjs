// `unsupported` 必须带 reason code。`details` 是 `status --json` 里唯一回答「为什么」的字段，
// 而站点集合为空（锚点一个都没找到）恰恰是**最常见**的那种 unsupported——新版 Claude 结构变了。
// 空数组会让消费方拿不到任何可编程的原因。已由 status.schema.json 的条件约束锁住：
// `state === 'unsupported'` 时 `details` 必须非空，任一侧退化会直接打红。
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

const ENUM_CORE = Buffer.from('enum(["sonnet","opus","haiku","fable"])', 'latin1')
const FACTORY_ARGS = '(["sonnet","opus","haiku","fable"])'
const DESCRIBE_PREFIX = Buffer.from('.optional().describe(`Optional model override for this agent', 'latin1')
const MODEL_PREFIX = Buffer.from('model:', 'latin1')
const SCAN_TAIL_BYTES = 64 * 1024 * 1024
const UNKNOWN_LOOKBACK = 512

export const AGENT_MODEL_SITES = Object.freeze([{ kind: 'schema', essential: true }])

function patchedCore() {
  const base = 'string()'
  const fill = ENUM_CORE.length - base.length - 4
  const label = ' any model '
  if (fill < label.length) throw new Error('agent-model replacement cannot remain equal length')
  return Buffer.from(`${base}/*${label}${'.'.repeat(fill - label.length)}*/`, 'latin1')
}

const PATCHED_CORE = patchedCore()

function receiverAt(bytes, coreOffset) {
  if (coreOffset === 0 || bytes[coreOffset - 1] !== 0x2e) return null
  const modelOffset = bytes.lastIndexOf(MODEL_PREFIX, coreOffset - 1)
  if (modelOffset < Math.max(0, coreOffset - 128)) return null
  return bytes.subarray(modelOffset + MODEL_PREFIX.length, coreOffset - 1).toString('latin1')
}

function identifierBefore(bytes, end, lower) {
  let start = end
  while (start > lower && /[A-Za-z0-9_$]/.test(String.fromCharCode(bytes[start - 1]))) start--
  if (start === end || !/[A-Za-z_$]/.test(String.fromCharCode(bytes[start]))) return null
  return bytes.subarray(start, end).toString('latin1')
}

// 等长填充必须落在注释**内部**：`$()/*$r.....*/` 合法，而 `$()/*$r*/.....` 会让后随的 `.optional()` 前出现连续裸点，不是合法 JavaScript。字节 roundtrip 与 golden 比对对此不敏感。
function factoryPatchedCore(enumHelper, stringHelper) {
  const clean = `${enumHelper}${FACTORY_ARGS}`
  const head = `${stringHelper}()/*${enumHelper}`
  const tail = '*/'
  if (head.length + tail.length > clean.length) return null
  return Buffer.from(head + '.'.repeat(clean.length - head.length - tail.length) + tail, 'latin1')
}

// 同一个 schema 对象里 `description:` 用的是 string 工厂（`description:$().describe(...)`），它就是补丁要换上的 helper。
// 回看规则与 Python 逐字一致：`description:` 必须整个落在 `model:` 之前 256 字节内，其后第一个 `()` 也必须在 `model:` 之前。
// 曾写成 `indexOf('()', from, modelOffset)`，而 `Buffer#indexOf` 的第三个参数是 encoding、不是终点，上界从未生效。
const DESCRIPTION_PREFIX = Buffer.from('description:', 'latin1')
const DESCRIPTION_LOOKBACK = 256

function descriptionStringHelper(bytes, modelOffset) {
  const descriptionOffset = bytes.lastIndexOf(DESCRIPTION_PREFIX, modelOffset - DESCRIPTION_PREFIX.length)
  if (descriptionOffset === -1 || descriptionOffset < Math.max(0, modelOffset - DESCRIPTION_LOOKBACK)) return null
  const callOffset = bytes.indexOf(Buffer.from('()', 'latin1'), descriptionOffset)
  if (callOffset === -1 || callOffset + 2 > modelOffset) return null
  return identifierBefore(bytes, callOffset, descriptionOffset + DESCRIPTION_PREFIX.length)
}

// 2.1.314 起上游把 enum 数组提升成另一个 chunk 导出的常量：`model:B(cFi).optional().describe(...)`。
// clean core 只有 `E(C)` 这几个字节，没有空间像前两种 variant 那样在注释里保住原 helper 名，所以 patched 形态是 string helper 调用加 ASCII 空格补齐（`o()   `），E 与 C 都不再出现在 patched 字节里：反向只能经 matching clean baseline 重放，`reverse` 遇到它会拒绝。
// 至少要留一个空格：没有补齐空格的 `S()` 与上游原生的 string schema 无法区分，那种情形按未审计处理。
// 常量 C 的内容不在审计范围内——它定义在另一个 chunk，验证它要扫整个文件；而无论 C 是什么，patched 后的 schema 都是 string，补丁效果不依赖它。
const HOISTED_PREFIX = 'hoisted->'

function identifierAt(bytes, start, end) {
  const text = bytes.subarray(start, end).toString('latin1')
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(text) ? text : null
}

function hoistedVariant(bytes, suffixOffset) {
  const close = suffixOffset - 1
  if (close < 0 || bytes[close] !== 0x29) return hoistedPatched(bytes, suffixOffset)
  const constant = identifierBefore(bytes, close, Math.max(0, close - 64))
  const open = constant ? close - constant.length - 1 : -1
  if (!constant || open < 0 || bytes[open] !== 0x28) return null
  const enumHelper = identifierBefore(bytes, open, Math.max(0, open - 64))
  const localOffset = enumHelper ? open - enumHelper.length : -1
  if (!enumHelper || localOffset < MODEL_PREFIX.length) return null
  if (!bytes.subarray(localOffset - MODEL_PREFIX.length, localOffset).equals(MODEL_PREFIX)) return null
  const stringHelper = descriptionStringHelper(bytes, localOffset - MODEL_PREFIX.length)
  if (!stringHelper || stringHelper === enumHelper) return null
  const padding = enumHelper.length + constant.length - stringHelper.length
  if (padding < 1) return null
  return {
    localOffset,
    clean: bytes.subarray(localOffset, suffixOffset),
    patched: Buffer.from(`${stringHelper}()${' '.repeat(padding)}`, 'latin1'),
    receiver: `${HOISTED_PREFIX}${stringHelper}`,
    state: CLEAN,
  }
}

function hoistedPatched(bytes, suffixOffset) {
  let end = suffixOffset
  while (end > 0 && bytes[end - 1] === 0x20) end--
  if (end === suffixOffset || end < 2 || bytes[end - 1] !== 0x29 || bytes[end - 2] !== 0x28) return null
  const helper = identifierBefore(bytes, end - 2, Math.max(0, end - 2 - 64))
  const localOffset = helper ? end - 2 - helper.length : -1
  if (!helper || localOffset < MODEL_PREFIX.length || !identifierAt(bytes, localOffset, end - 2)) return null
  if (!bytes.subarray(localOffset - MODEL_PREFIX.length, localOffset).equals(MODEL_PREFIX)) return null
  if (descriptionStringHelper(bytes, localOffset - MODEL_PREFIX.length) !== helper) return null
  return {
    localOffset,
    clean: null,
    patched: bytes.subarray(localOffset, suffixOffset),
    receiver: `${HOISTED_PREFIX}${helper}`,
    state: PATCHED,
  }
}

function factoryVariant(bytes, suffixOffset) {
  const args = Buffer.from(FACTORY_ARGS, 'latin1')
  const argsOffset = suffixOffset - args.length
  const enumHelper = argsOffset < 0 ? null : identifierBefore(bytes, argsOffset, Math.max(0, argsOffset - 32))
  const modelOffset = bytes.lastIndexOf(MODEL_PREFIX, suffixOffset)
  if (enumHelper && modelOffset >= Math.max(0, suffixOffset - 256)) {
    const localOffset = argsOffset - enumHelper.length
    const clean = Buffer.from(`${enumHelper}${FACTORY_ARGS}`, 'latin1')
    if (localOffset === modelOffset + MODEL_PREFIX.length && bytes.subarray(localOffset, suffixOffset).equals(clean)) {
      const stringHelper = descriptionStringHelper(bytes, modelOffset)
      const patched = stringHelper ? factoryPatchedCore(enumHelper, stringHelper) : null
      if (patched?.length === clean.length) return { localOffset, clean, patched, receiver: `${enumHelper}->${stringHelper}`, state: CLEAN }
    }
  }
  const modelCoreOffset = modelOffset === -1 ? -1 : modelOffset + MODEL_PREFIX.length
  if (modelCoreOffset >= 0) {
    const patchedText = bytes.subarray(modelCoreOffset, suffixOffset).toString('latin1')
    const match = /^([A-Za-z_$][A-Za-z0-9_$]*)\(\)\/\*([A-Za-z_$][A-Za-z0-9_$]*)\.*\*\/$/.exec(patchedText)
    if (match) {
      const clean = Buffer.from(`${match[2]}${FACTORY_ARGS}`, 'latin1')
      const patched = factoryPatchedCore(match[2], match[1])
      if (patched?.equals(bytes.subarray(modelCoreOffset, suffixOffset))) return { localOffset: modelCoreOffset, clean, patched, receiver: `${match[2]}->${match[1]}`, state: PATCHED }
    }
  }
  return null
}

function locate(bytes, baseOffset = 0) {
  const sites = []
  for (const suffixOffset of findAll(bytes, DESCRIBE_PREFIX)) {
    const localOffset = suffixOffset - ENUM_CORE.length
    const value = localOffset < 0 ? null : bytes.subarray(localOffset, suffixOffset)
    const state = value?.equals(ENUM_CORE) ? CLEAN : value?.equals(PATCHED_CORE) ? PATCHED : null
    if (state) {
      sites.push({ offset: baseOffset + localOffset, localOffset, length: ENUM_CORE.length, receiver: receiverAt(bytes, localOffset), state, clean: ENUM_CORE, patched: PATCHED_CORE, suffixOffset })
      continue
    }
    const variant = factoryVariant(bytes, suffixOffset) ?? hoistedVariant(bytes, suffixOffset)
    if (!variant) continue
    sites.push({ offset: baseOffset + variant.localOffset, ...variant, length: suffixOffset - variant.localOffset, suffixOffset })
  }
  return sites.sort((left, right) => left.offset - right.offset)
}

function locateUnknown(bytes, baseOffset = 0) {
  const sites = []
  const knownSuffixes = new Set(locate(bytes).map((site) => site.suffixOffset))
  for (const suffixOffset of findAll(bytes, DESCRIBE_PREFIX)) {
    if (knownSuffixes.has(suffixOffset)) continue
    const modelOffset = bytes.lastIndexOf(MODEL_PREFIX, suffixOffset)
    if (modelOffset < Math.max(0, suffixOffset - UNKNOWN_LOOKBACK)) continue
    const modelCoreOffset = modelOffset + MODEL_PREFIX.length
    const dotOffset = bytes.indexOf(0x2e, modelCoreOffset)
    if (dotOffset !== -1 && dotOffset < suffixOffset - 1) {
      const localOffset = dotOffset + 1
      sites.push({
        offset: baseOffset + localOffset,
        localOffset,
        length: suffixOffset - localOffset,
        receiver: bytes.subarray(modelCoreOffset, dotOffset).toString('latin1'),
        state: UNSUPPORTED,
        suffixOffset,
      })
      continue
    }
    const callOffset = bytes.indexOf(0x28, modelCoreOffset)
    const helper = callOffset === -1 || callOffset >= suffixOffset
      ? null
      : identifierBefore(bytes, callOffset, modelCoreOffset)
    if (!helper || callOffset - helper.length !== modelCoreOffset) continue
    sites.push({
      offset: baseOffset + modelCoreOffset,
      localOffset: modelCoreOffset,
      length: suffixOffset - modelCoreOffset,
      receiver: helper,
      state: UNSUPPORTED,
      suffixOffset,
    })
  }
  return sites
}

function hasUnknownVariant(bytes) {
  return locateUnknown(bytes).length > 0
}

function records(bytes) {
  const sites = [...locate(bytes), ...locateUnknown(bytes)].sort((left, right) => left.offset - right.offset)
  return sites.map((entry, index) => ({
    id: `agent-model:schema:${index}`,
    offset: entry.offset,
    length: entry.length,
    receiver: entry.receiver,
    state: entry.state,
  }))
}

function detect(bytes) {
  if (hasUnknownVariant(bytes)) return { state: UNSUPPORTED, sites: 0, code: 'agent_model_variant_unsupported' }
  const sites = locate(bytes)
  const state = stateOf(sites.map((site) => site.state))
  // 锚点一个都没找到时 stateOf 返回 unsupported——那一支同样必须带 code，见文件头注释。
  const result = state === UNSUPPORTED
    ? { state, sites: sites.length, code: 'agent_model_variant_unsupported' }
    : { state, sites: sites.length }
  if (sites.length === 1 && sites[0].state === CLEAN) {
    result.replacement_prefix = sites[0].receiver?.includes('->')
      ? `model:${sites[0].receiver.split('->')[1]}()`
      : `model:${sites[0].receiver}.string()`
  }
  return result
}

function probeWindows(readerOrSize) {
  const size = typeof readerOrSize === 'number' ? readerOrSize : readerOrSize?.size
  if (!Number.isSafeInteger(size) || size < 0) throw new TypeError('size must be a non-negative safe integer')
  return [[Math.max(0, size - SCAN_TAIL_BYTES), size]]
}

function detectWindows(windows) {
  const normalized = normalizeWindows(windows)
  if (normalized.some((window) => locateUnknown(window.bytes, window.offset).length > 0)) {
    return { state: UNSUPPORTED, sites: 0, code: 'agent_model_variant_unsupported' }
  }
  const sites = normalized.flatMap((window) => locate(window.bytes, window.offset))
  const state = stateOf(sites.map((site) => site.state))
  return state === UNSUPPORTED
    ? { state, sites: sites.map((site) => site.offset), code: 'agent_model_variant_unsupported' }
    : { state, sites: sites.map((site) => site.offset) }
}

function coreFor(site, state) {
  if (state === PATCHED) return site.patched
  if (!site.clean) throw substateError(`${site.receiver} cannot be reversed from patched bytes; restore it from a clean baseline`)
  return site.clean
}

function transform(bytes, from, to, options) {
  if (hasUnknownVariant(bytes)) {
    const error = new Error('agent_model_variant_unsupported: unaudited model enum')
    error.code = 'agent_model_variant_unsupported'
    throw error
  }
  const output = writable(bytes, options)
  let edits = 0
  for (const site of locate(output)) {
    if (site.state !== from) continue
    coreFor(site, to).copy(output, site.localOffset)
    edits++
  }
  return { bytes: output, edits }
}

function replaySubstates(bytes, desired, options) {
  if (hasUnknownVariant(bytes)) throw substateError('agent-model baseline contains an unaudited variant')
  const output = writable(bytes, options)
  const current = records(output)
  validateReplay(current, desired)
  for (let index = 0; index < current.length; index++) {
    if (desired[index].receiver !== current[index].receiver) throw substateError(`receiver mismatch for ${current[index].id}`)
    const live = locate(output).find((site) => site.offset === current[index].offset)
    if (!live) throw substateError(`variant mismatch for ${current[index].id}`)
    coreFor(live, desired[index].state).copy(output, current[index].offset)
  }
  return { bytes: output, edits: current.filter((site, index) => site.state !== desired[index].state).length }
}

export const agentModelFeature = new Feature({
  name: 'agent-model',
  title: 'Agent model override',
  description: 'Replace every audited Agent model enum with an equal-length receiver-preserving string schema.',
  semantics_version: 3,
  requires: ['source-exec'],
  reversible: true,
  sites: AGENT_MODEL_SITES,
  detect,
  probe_windows: probeWindows,
  detect_windows: detectWindows,
  observe_substates: records,
  replay_substates: replaySubstates,
  apply: (bytes, options) => transform(bytes, CLEAN, PATCHED, options),
  reverse: (bytes, options) => transform(bytes, PATCHED, CLEAN, options),
})