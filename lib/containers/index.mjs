// lib/containers/index.mjs — 容器格式分派与归一化输出契约。
//
// 这一层的**唯一**职责是回答「这个文件里的具名字节区间在哪」。它不认识 Bun 格式——不认 trailer、
// 不认 Offsets、不认 blob（那些定居在 lib/module-graph.mjs）。这维持 docs/bun-sfx-format.md 已声明
// 的分层，也是加两个格式只需碰这一层的原因。
//
// 填到 reader 上的三样东西（spec §3.2）：
//   reader.sections     原生名字 → section 条目的 map（richest-context：原生元数据完整透出，不预裁剪）
//   reader.sectionList  有序全量数组。**必需**：真实 claude.exe 有两个 section 同名 `__DATA,_`（PE 名字
//                       段只有 8 字节，长名被截断），纯 map 会静默丢一条
//   reader.container    { format, roles }，roles 是归一化角色，免得下游各自写死格式名
import { isElf, parseElf } from './elf.mjs'
import { isPe, parsePe } from './pe.mjs'
import { isMacho, parseMacho } from './macho.mjs'

export const SUPPORTED_FORMATS = Object.freeze(['elf', 'pe', 'macho'])

const PARSERS = [
  { format: 'elf', matches: isElf, parse: parseElf },
  { format: 'pe', matches: isPe, parse: parsePe },
  { format: 'macho', matches: isMacho, parse: parseMacho },
]

// readContainer(reader, path) —— 按 magic 分派，把解析结果填到 reader 上并返回 container 描述。
export function readContainer(reader, path) {
  const head = reader.slice(0, Math.min(reader.size, 4))
  const parser = PARSERS.find((p) => p.matches(head))
  if (!parser) {
    // 用户实际撞到的错就出在这里：旧实现拿 ELF 的名义拒绝一切非 ELF 输入，报 "not an ELF file"，
    // 对着一个合法的 PE32+ 完全是误导。现在报**实际 magic** 和支持列表。
    const magic = head.toString('hex') || '(empty file)'
    throw new Error(`readBinary: unrecognized container format (magic ${magic}); supported: ${SUPPORTED_FORMATS.join(', ')} — ${path}`)
  }

  const parsed = parser.parse(reader, path)
  return applyContainer(reader, parsed)
}

// 显式的 ELF-only 入口：readElfBinary 走这条，错误文案保持 "not an ELF file (bad magic)"。
export function readElfContainer(reader, path) {
  return applyContainer(reader, parseElf(reader, path))
}

function applyContainer(reader, parsed) {
  const { format, sectionList, engineNames, bunName, native } = parsed

  // map 保留**首次**命中（与 PE 加载器按序解析的直觉一致）；完整性由 sectionList 承担。
  const sections = {}
  for (const entry of sectionList) {
    if (!(entry.name in sections)) sections[entry.name] = entry
  }

  const container = {
    format,
    bunName,
    roles: {
      bun: sections[bunName] ?? null,
      engine: engineNames.map((name) => sections[name]).filter(Boolean),
    },
    native,
  }

  reader.sections = sections
  reader.sectionList = sectionList
  reader.container = container
  // ELF 消费方（test/bun-binary.test.mjs、test/layout.test.mjs）历来读 reader.elf.shoff 等字段，保留。
  reader.elf = format === 'elf' ? native : undefined
  return container
}
