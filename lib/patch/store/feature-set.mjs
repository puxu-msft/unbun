// feature roster identity：把「有哪些 feature、各自什么语义」从契约名字上拆下来，单独成轴。
//
// 旧设计把名册焊死在 `feature_contract` 的含义里（`claude-v1` 逐字定义为「registry 顺序为
// source-exec、agent-model、channels」），于是**增加任何一个 feature 都构成契约破坏**。重写后
// `feature_contract` 只管协议形状，名册由本模块的 digest 管。详见 docs/shared-store-format.md §5。
//
// ## 为什么规范化必须逐字节定死
//
// 「规范化 JSON」这四个字不够。实测同一份名册的三种合法序列化：
//
//   JS   JSON.stringify           {"digest":"x","features":[{"name":"session-gc",...
//   PY   json.dumps 默认           {"digest": "x", "features": [{"name": "session-gc", ...   ← 有空格
//   PY   separators + sort_keys   {..."name":"session-gc","replay_rank":3,...                ← 键序不同
//
// 三种互不相同 ⇒ 两套实现会对同一份名册算出不同 digest，而它们本该互相印证。故采用
// **RFC 8785 JSON Canonicalization Scheme**：UTF-8、键按 UTF-16 code unit 升序、零多余空白、
// 数字按 ECMAScript `Number::toString`。
import { createHash } from 'node:crypto'

// RFC 8785 的字符串转义表。控制字符走 \u00XX，其余按 JSON 最小转义。
const ESCAPES = new Map([
  [0x08, '\\b'],
  [0x09, '\\t'],
  [0x0a, '\\n'],
  [0x0c, '\\f'],
  [0x0d, '\\r'],
  [0x22, '\\"'],
  [0x5c, '\\\\'],
])

function canonicalString(value) {
  let out = '"'
  for (const character of value) {
    const code = character.codePointAt(0)
    const escape = ESCAPES.get(code)
    if (escape) out += escape
    else if (code < 0x20) out += `\\u${code.toString(16).padStart(4, '0')}`
    else out += character
  }
  return `${out}"`
}

function canonicalNumber(value) {
  if (!Number.isFinite(value)) throw new TypeError('feature-set digest cannot encode a non-finite number')
  // RFC 8785 要求按 ECMAScript Number::toString 序列化，`String(value)` 正是它；`-0` 归一为 `0`。
  return Object.is(value, -0) ? '0' : String(value)
}

// RFC 8785 按 **UTF-16 code unit** 升序排键，不是按 code point，也不是按 locale。
// 对纯 ASCII 的键两者一致，但依赖那个巧合就是把正确性押在输入形态上。
function compareKeys(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

export function canonicalize(value) {
  if (value === null) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return canonicalNumber(value)
  if (typeof value === 'string') return canonicalString(value)
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort(compareKeys)
    return `{${keys.map((key) => `${canonicalString(key)}:${canonicalize(value[key])}`).join(',')}}`
  }
  throw new TypeError(`feature-set digest cannot encode ${typeof value}`)
}

// digest 的输入**不是**只有名字。两套实现可以名单相同而对依赖闭包、重放顺序或 essential 分类
// 作出不同判断——那样 digest 相同却行为分歧，比没有 digest 更糟（它会给出一个假的一致性证明）。
// 故每一项都必须进摘要：
//
//   name               名册本身
//   semantics_version  字节语义变了而名字没变时的唯一区分手段
//   requires           依赖图不同 ⇒ 闭包与「拒绝移除」的判断不同
//   replay_rank        重放顺序不同 ⇒ 同一目标集合可能产出不同字节
//   reversible         决定能否从 patched 反推 clean baseline
//   sites              每站点的 kind + essential：分类不同 ⇒ 同一二进制一侧 unsupported 一侧 patched
export function describeFeature(feature, replayRank, sites) {
  return {
    name: feature.name,
    semantics_version: feature.semantics_version ?? 1,
    requires: [...feature.requires].sort(compareKeys),
    replay_rank: replayRank,
    reversible: feature.reversible,
    sites: sites ? sites.map((site) => ({ kind: site.kind, essential: site.essential === true })) : null,
  }
}

// 生产 feature 直接携带 `sites`，使 essential 分类与 detect/apply 共用同一声明；`siteTables` 仅保留
// 为独立 digest 测试注入 mutation。这样摘要不是一份会与实际行为漂移的平行清单。
export function describeRegistry(registry, siteTables = {}) {
  const order = registry.topologicalNames()
  return registry.features()
    .map((feature) => describeFeature(feature, order.indexOf(feature.name), siteTables[feature.name] ?? feature.sites))
    .sort((left, right) => compareKeys(left.name, right.name))
}

export function featureSetDigest(registry, siteTables) {
  return createHash('sha256').update(canonicalize(describeRegistry(registry, siteTables)), 'utf8').digest('hex')
}

export function featureSet(registry, siteTables) {
  return {
    digest: featureSetDigest(registry, siteTables),
    features: describeRegistry(registry, siteTables),
  }
}

export class FeatureSetMismatchError extends Error {
  constructor({ expected, observed }) {
    const expectedNames = new Set(expected.features.map((feature) => feature.name))
    const observedNames = new Set(observed.features.map((feature) => feature.name))
    const added = [...expectedNames].filter((name) => !observedNames.has(name))
    const removed = [...observedNames].filter((name) => !expectedNames.has(name))
    const changed = expected.features
      .filter((feature) => observedNames.has(feature.name))
      .filter((feature) => {
        const match = observed.features.find((candidate) => candidate.name === feature.name)
        return canonicalize(feature) !== canonicalize(match)
      })
      .map((feature) => feature.name)

    // 错误必须**当场可自助恢复**：光说 digest 不匹配，读者得自己去比两份名册。
    const detail = [
      added.length > 0 ? `this build adds ${added.join(', ')}` : null,
      removed.length > 0 ? `this build no longer has ${removed.join(', ')}` : null,
      changed.length > 0 ? `byte semantics changed for ${changed.join(', ')}` : null,
    ].filter(Boolean).join('; ') || 'the rosters differ in a field that is part of the digest'

    super(
      `feature_set_mismatch: the stored asset was written for a different feature roster (${detail}). `
      + `stored digest ${observed.digest}, this build ${expected.digest}. `
      + 'Roster changes do not migrate assets: establish a fresh baseline from a clean target binary. '
      + 'If the target already carries an irreversible patch and has no matching baseline, clean bytes '
      + 'cannot be recovered from it and a clean install is required.',
    )
    this.name = 'FeatureSetMismatchError'
    this.code = 'feature_set_mismatch'
    this.exitCode = 1
    this.details = { expected: expected.digest, observed: observed.digest, added, removed, changed }
  }
}

export function assertFeatureSet(registry, storedFeatureSet, siteTables) {
  const expected = featureSet(registry, siteTables)
  if (!storedFeatureSet || typeof storedFeatureSet !== 'object') {
    throw new FeatureSetMismatchError({ expected, observed: { digest: 'absent', features: [] } })
  }
  if (storedFeatureSet.digest !== expected.digest) {
    throw new FeatureSetMismatchError({
      expected,
      observed: { digest: storedFeatureSet.digest ?? 'absent', features: storedFeatureSet.features ?? [] },
    })
  }
  return expected
}
