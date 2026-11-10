import { buf, createSiteFeature, matchesAt, skipIdentifier } from './site-grammar.mjs'

// 草稿 = 你在输入框里打了但**没发送**的文字。写入点 `app.pretty.js:471779` 每 300ms 防抖保存
// `{ q: <输入框内容>, collapsed: [...], ts }` 到 `~/.claude/jobs/.draft-<sha256(键)[0:8]>`；
// `bash` 模式下 `q` 带 `!` 前缀。正常发送后会被清理，`bYo()` 收的是**异常残留**（崩溃、强杀、
// 切走没回来）。
//
// 两个站点必须成对，只做一个等于什么也没做：
//
//   * `bYo()` 按固定 24h TTL 删文件——注意它有**三个**调用点，其中 `:473451` 在 retention sweep
//     的编排之外，所以必须补**函数体**而不是调用点。
//   * `Xef()` 读取时用**同一个** 24h 阈值拒绝超龄草稿。只让文件不被删，UI 照样不还给你，
//     用户可观察行为分毫不变。
//
// 这是「删除面完整性」与「可用性完整性」两个维度。完整取证见 docs/session-retention.md §6。
// 锚点只取字符串字面量本身。第一版写的是 `Vc("job_sweep_drafts"`——`Vc` 是包装函数的 minified
// 局部名，2.1.214/2.1.217 里它不叫这个，于是那两个版本明明有这个机制却被判 unsupported。
const ANCHOR = buf('"job_sweep_drafts"')

const SITES = [
  {
    kind: 'sweep',
    essential: true,
    anchor: ANCHOR,
    // 补过滤器而不是内层 TTL 判断：内层之外还有一条「文件读不出来就直接 rm」的路径，只补 TTL
    // 挡不住它。`/` 是路径分隔符，`readdir` 返回的文件名不可能包含它，故 startsWith 恒假。
    clean: buf('".draft-"'),
    patched: buf('"/draft-"'),
    // 正向：… ".filter((" IDENT ")=>" IDENT ".startsWith(" <CORE> "))"
    parse(bytes, anchorOffset) {
      const limit = Math.min(bytes.length, anchorOffset + 400)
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
    kind: 'read-ttl',
    essential: true,
    anchor: ANCHOR,
    // `(-1/0)/**/` 求值为 -Infinity，`-Infinity - ts > 86400000` 对任何数值 ts 恒假（ts 为 NaN
    // 时比较同样为 false），于是超龄草稿不再被拒绝恢复。`Date.now()` 是固定字面量、里面的
    // `Date`/`now` 是全局内置名而非 minifier 会改的局部名，故替换区间仍是可逆的。
    clean: buf('Date.now()'),
    patched: buf('(-1/0)/**/'),
    // 反向：";if(" <CORE> "-" IDENT ">" IDENT ")return;return{"
    //
    // 与 sweep 共用锚点：本站点紧接在 `}async function bYo(){return Vc("job_sweep_drafts",`
    // 之前，不到 150 字节。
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

const built = createSiteFeature({
  name: 'draft-retention',
  title: 'Unsent prompt drafts',
  description: 'Keep unsent input-box drafts on disk and let the agent view restore them regardless of age.',
  requires: ['source-exec'],
  sites: SITES,
})

export const draftRetentionFeature = built.feature
export const __testing = built.__testing
