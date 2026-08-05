import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import path from 'node:path'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import {unified} from 'unified'

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function git(root, args, options = {}) {
  return execFileSync('git', args, {cwd: root, encoding: 'utf8', ...options}).trim()
}

export function trackedPaths(root, revision) {
  const output = git(root, ['ls-tree', '-r', '--name-only', revision])
  return output ? output.split('\n').filter(Boolean) : []
}

export function readRevisionFile(root, revision, relativePath) {
  return execFileSync('git', ['show', `${revision}:${relativePath}`], {cwd: root})
}

export function parseMarkdown(source) {
  const frontmatter = frontmatterRange(source)
  const parsable = frontmatter
    ? source.slice(0, frontmatter.start) + frontmatter.value.replace(/[^\n]/gu, ' ') + source.slice(frontmatter.end)
    : source
  return unified().use(remarkParse).use(remarkGfm).parse(parsable)
}

export function plainText(node) {
  if (typeof node.value === 'string') return node.value
  return (node.children ?? []).map(plainText).join('')
}

export function visit(node, callback, ancestors = []) {
  callback(node, ancestors)
  for (const child of node.children ?? []) visit(child, callback, [...ancestors, node])
}

export function frontmatterRange(source) {
  if (!source.startsWith('---\n')) return null
  const end = source.indexOf('\n---\n', 4)
  if (end === -1) return null
  return {start: 0, end: end + 5, value: source.slice(0, end + 5)}
}

export function lineAt(source, offset) {
  return source.slice(0, offset).split('\n').length
}

export function resolveRepositoryPath(sourcePath, destination) {
  if (!destination || destination.startsWith('#') || /^[a-z][a-z+.-]*:/iu.test(destination)) return null
  const withoutAnchor = destination.split('#', 1)[0]
  if (!withoutAnchor) return null
  return path.posix.normalize(path.posix.join(path.posix.dirname(sourcePath), withoutAnchor))
}
