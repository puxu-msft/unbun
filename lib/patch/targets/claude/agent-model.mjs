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

function factoryVariant(bytes, suffixOffset) {
  const args = Buffer.from(FACTORY_ARGS, 'latin1')
  const argsOffset = suffixOffset - args.length
  const enumHelper = argsOffset < 0 ? null : identifierBefore(bytes, argsOffset, Math.max(0, argsOffset - 32))
  const modelOffset = bytes.lastIndexOf(MODEL_PREFIX, suffixOffset)
  if (enumHelper && modelOffset >= Math.max(0, suffixOffset - 256)) {
    const localOffset = argsOffset - enumHelper.length
    const clean = Buffer.from(`${enumHelper}${FACTORY_ARGS}`, 'latin1')
    if (localOffset === modelOffset + MODEL_PREFIX.length && bytes.subarray(localOffset, suffixOffset).equals(clean)) {
      const descriptionOffset = bytes.lastIndexOf(Buffer.from('description:', 'latin1'), modelOffset)
      const callOffset = descriptionOffset === -1 ? -1 : bytes.indexOf(Buffer.from('()', 'latin1'), descriptionOffset, modelOffset)
      const stringHelper = callOffset === -1 ? null : identifierBefore(bytes, callOffset, descriptionOffset + 'description:'.length)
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
    const factory = factoryVariant(bytes, suffixOffset)
    if (!factory) continue
    sites.push({ offset: baseOffset + factory.localOffset, ...factory, length: factory.clean.length, suffixOffset })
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
    ;(to === PATCHED ? site.patched : site.clean).copy(output, site.localOffset)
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
    ;(desired[index].state === PATCHED ? live.patched : live.clean).copy(output, current[index].offset)
  }
  return { bytes: output, edits: current.filter((site, index) => site.state !== desired[index].state).length }
}

export const agentModelFeature = new Feature({
  name: 'agent-model',
  title: 'Agent model override',
  description: 'Replace every audited Agent model enum with an equal-length receiver-preserving string schema.',
  semantics_version: 2,
  requires: [],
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