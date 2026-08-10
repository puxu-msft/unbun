import {existsSync, readFileSync, readdirSync} from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseMarkdown, plainText, resolveRepositoryPath, visit} from './lib/doc-manifest-utils.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 这个闸门只保留一条规则：仓内 Markdown 链接和锚点必须解析得到。
//
// 判据与断言是同一件事——「读者点得到吗」由目标文件是否存在、锚点是否在目标标题集合里直接判定，不依赖任何由被检查方自己生成的期望集，因此它不会随文档怎么组织而失效。
//
// 曾经并存的导航距离、归档索引、命名形状和模块入口检查已退役：它们要么把目录深度和权威文件名写死进脚本，要么用词表（「验证 / 风险 / provenance」之类）冒充语义判定——一份认真写了验证边界但没用这些词的文档会被判红，而塞进关键词的空文档照样通过。谓词与它声称的任务不是一回事。

function markdownPaths(root, directory = root) {
  const paths = []
  for (const entry of readdirSync(directory, {withFileTypes: true})) {
    if (['.git', '.worktree', '.venv', 'node_modules'].includes(entry.name)) continue
    const absolute = path.join(directory, entry.name)
    if (entry.isDirectory()) paths.push(...markdownPaths(root, absolute))
    else if (entry.name.endsWith('.md')) paths.push(path.relative(root, absolute).split(path.sep).join('/'))
  }
  return paths.sort()
}

function linksAndHeadings(root, files) {
  const documents = new Map()
  for (const file of files) {
    const source = readFileSync(path.join(root, file), 'utf8')
    const tree = parseMarkdown(source)
    const headings = []
    const links = []
    const slugCounts = new Map()
    visit(tree, (node) => {
      if (node.type === 'heading') {
        const base = plainText(node).toLowerCase().trim().replace(/[^\p{Letter}\p{Number}\s-]/gu, '').replace(/\s+/gu, '-').replace(/-+/gu, '-')
        const count = slugCounts.get(base) ?? 0
        slugCounts.set(base, count + 1)
        headings.push(count ? `${base}-${count}` : base)
      }
      if (['link', 'definition'].includes(node.type) && node.url) links.push({destination: node.url, resolved: resolveRepositoryPath(file, node.url), line: node.position?.start?.line})
    })
    documents.set(file, {source, headings: new Set(headings), links})
  }
  return documents
}

function linkErrors({root, documents, retiredPaths}) {
  const errors = []
  for (const [source, document] of documents) {
    for (const link of document.links) {
      if (!link.resolved) continue
      const [, anchor] = link.destination.split('#', 2)
      const destination = link.resolved
      if (retiredPaths.includes(destination)) {
        errors.push({source, destination, line: link.line, reason: 'retired-destination'})
        continue
      }
      if (!existsSync(path.join(root, destination))) {
        errors.push({source, destination, line: link.line, reason: 'missing-destination'})
        continue
      }
      if (anchor && destination.endsWith('.md') && !documents.get(destination)?.headings.has(anchor)) {
        errors.push({source, destination: `${destination}#${anchor}`, line: link.line, reason: 'missing-anchor'})
      }
    }
  }
  return errors
}

export function runLongTermChecks({root = ROOT, mode = 'worktree', retiredPaths = []}) {
  const files = markdownPaths(root)
  const documents = linksAndHeadings(root, files)
  const rules = [
    {rule_id: 'DOC-LINK-001', hits: [...documents.values()].reduce((sum, document) => sum + document.links.length, 0), errors: linkErrors({root, documents, retiredPaths})},
  ]
  return {ok: rules.every((rule) => rule.errors.length === 0), mode, rules}
}

function main(argv) {
  const rootIndex = argv.indexOf('--root')
  const root = rootIndex === -1 ? ROOT : path.resolve(argv[rootIndex + 1])
  const result = runLongTermChecks({root})
  if (argv.includes('--json')) console.log(JSON.stringify(result, null, 2))
  else {
    for (const rule of result.rules) for (const error of rule.errors) console.error(`${rule.rule_id}: ${JSON.stringify(error)}`)
    const [link] = result.rules
    console.error(`DOC-LINK-001: ${link.hits} links checked; ${link.errors.length} unresolved`)
  }
  if (!result.ok) process.exitCode = 1
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invoked) main(process.argv.slice(2))
