import { buf, createSiteFeature, isIdentifierPart, isIdentifierStart, matchesAt, skipIdentifier } from './site-grammar.mjs'

// Claude Code 的 retention sweep（遥测名 `tengu_retention_sweep`）把「删到哪一天为止」这个决定
// 收口在一个函数里，19 个调用点全部以 `null` 为「本轮不删任何东西」。而它**管不到**图片缓存：
// `bDp()` 在 sweep 的跳过判断**之前**无条件跑，删掉除当前会话外的全部 `image-cache/<sessionId>/`。
//
// 草稿的两个站点不在本 feature 里——交互式选项记录把它们拆成独立的 `draft-retention`，因为「停掉
// retention」与「保留没发出去的输入」是两件可以分别想要的事。
//
// 完整取证见 docs/session-retention.md。
const SITES = [
  {
    kind: 'cutoff',
    essential: true,
    anchor: buf('cleanupPeriodDays??'),
    // `r === 0` 这条分支是厂商写的「cleanupPeriodDays: 0 = 完全关闭」，只是 settings schema 后来
    // 把 0 拒了（`v.number().int().positive()`），让它从配置面不可达。本站点是把它重新接通。
    // `r || !0` 对任何 r（含 0 / NaN / undefined）恒真，不依赖「一定是正数」这个可被绕过的前提。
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
    essential: true,
    anchor: buf('Cleaned up old image cache: ${'),
    // 不补 `if(o.name===r)continue` 让它恒真——那个区间含标识符 `r`，吃掉它就无法精确逆向。
    // 改补 rm 的选项：`recursive:!1` 对目录会抛错（实测 bun 报 EFAULT，Node 报 ERR_FS_EISDIR），
    // 被紧邻的 `catch{}` 吞掉，目录存活；`force` 只压制 ENOENT，压不住这个。日志在逗号表达式里
    // 位于 rm 之后，故也不会误报「已清理」。
    //
    // 已知残余：`readdir` 未带 withFileTypes，`image-cache/` 下若有**散落文件**（非目录）仍会被
    // 删。真实布局里每个会话都是一个目录，故实践中不触发——但这一角覆盖不到，如实登记。
    clean: buf('0'),
    patched: buf('1'),
    // 反向："{recursive:!" <CORE> ",force:!0})," IDENT "(`" <锚点>
    //
    // **不要**把日志函数名写死进 tail。实测 2.1.214 是 `T(\`Cleaned up…`，2.1.217/2.1.220 是
    // `w(\`Cleaned up…`——那是个会漂的 minified 局部名。第一版把 `,force:!0}),w(\`` 整串固化，
    // 结果 2.1.214 明明有这个机制却被判 unsupported。所有单测都抓不到，因为它们只按 2.1.220
    // 校准；是真机跨版本只读探测把它逼出来的（见 test/patch/cross-version-anchors.test.mjs）。
    parse(bytes, anchorOffset) {
      const open = buf('(`')
      if (!matchesAt(bytes, anchorOffset - open.length, open, bytes.length)) return null
      const identEnd = anchorOffset - open.length
      let identStart = identEnd
      while (identStart > 0 && isIdentifierPart(bytes[identStart - 1])) identStart--
      if (identStart === identEnd || !isIdentifierStart(bytes[identStart])) return null
      const mid = buf(',force:!0}),')
      const coreOffset = identStart - mid.length - this.clean.length
      const head = buf('{recursive:!')
      if (coreOffset - head.length < Math.max(0, anchorOffset - 160)) return null
      if (!matchesAt(bytes, coreOffset - head.length, head, bytes.length)) return null
      if (!matchesAt(bytes, coreOffset + this.clean.length, mid, bytes.length)) return null
      return { coreOffset }
    },
  },
]

const built = createSiteFeature({
  name: 'session-gc',
  title: 'Session retention sweep',
  description: 'Stop the cleanupPeriodDays retention sweep and the startup image-cache purge from deleting anything.',
  requires: ['source-exec'],
  sites: SITES,
})

export const sessionGcFeature = built.feature
export const __testing = built.__testing
