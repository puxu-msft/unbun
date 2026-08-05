import {existsSync, readFileSync, readdirSync, statSync} from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseMarkdown, plainText, resolveRepositoryPath, visit} from './lib/doc-manifest-utils.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function markdownPaths(root, directory = root) {
  const paths = []
  for (const entry of readdirSync(directory, {withFileTypes: true})) {
    if (entry.name === '.git' || entry.name === '.worktree' || entry.name === '.venv' || entry.name === 'node_modules') continue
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
      const [rawPath, anchor] = link.destination.split('#', 2)
      const destination = link.resolved
      if (retiredPaths.includes(destination)) {
        errors.push({source, destination, line: link.line, reason: 'retired-destination'})
        continue
      }
      const absolute = path.join(root, destination)
      if (!existsSync(absolute)) {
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

function navigationErrors(documents) {
  const entrypoints = ['README.md', 'docs/README.md']
  const adjacency = new Map()
  for (const [source, document] of documents) {
    adjacency.set(source, document.links.map((link) => link.resolved).filter((target) => target && documents.has(target)))
  }
  const distance = new Map(entrypoints.filter((entry) => documents.has(entry)).map((entry) => [entry, 0]))
  const queue = [...distance.keys()]
  while (queue.length) {
    const source = queue.shift()
    for (const target of adjacency.get(source) ?? []) {
      if (distance.has(target)) continue
      distance.set(target, distance.get(source) + 1)
      queue.push(target)
    }
  }
  const errors = []
  for (const file of documents.keys()) {
    if (!file.startsWith('docs/')) continue
    const limit = file.includes('/archive-') ? 4 : 2
    if (!distance.has(file)) errors.push({file, reason: file.includes('/archive-') ? 'unreachable-archive-document' : 'unreachable-live-document'})
    else if (distance.get(file) > limit) errors.push({file, distance: distance.get(file), limit, reason: 'navigation-distance-exceeded'})
  }
  return errors
}

function archiveIndexErrors(root) {
  const errors = []
  const agents = path.join(root, 'docs', 'agents')
  if (!existsSync(agents)) return errors
  const stack = [agents]
  while (stack.length) {
    const directory = stack.pop()
    for (const entry of readdirSync(directory, {withFileTypes: true})) if (entry.isDirectory()) stack.push(path.join(directory, entry.name))
    if (!path.basename(directory).startsWith('archive-')) continue
    const index = path.join(directory, 'README.md')
    if (!existsSync(index)) {
      errors.push({archive: path.relative(root, directory), reason: 'missing-index'})
      continue
    }
    const indexed = new Set()
    const indexFile = path.relative(root, index).split(path.sep).join('/')
    const tree = parseMarkdown(readFileSync(index, 'utf8'))
    visit(tree, (node) => {
      if (node.type !== 'link' || !node.url || node.url.includes('://') || node.url.startsWith('#')) return
      const resolved = resolveRepositoryPath(indexFile, node.url)
      const relative = resolved && path.posix.relative(path.relative(root, directory).split(path.sep).join('/'), resolved)
      if (relative && !relative.startsWith('..')) indexed.add(relative)
    })
    const actual = []
    const collect = (current, prefix = '') => {
      for (const entry of readdirSync(current, {withFileTypes: true})) {
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name
        if (entry.isDirectory()) collect(path.join(current, entry.name), relative)
        else if (!(relative === 'README.md')) actual.push(relative)
      }
    }
    collect(directory)
    for (const member of actual) if (!indexed.has(member)) errors.push({archive: path.relative(root, directory), member, reason: 'unindexed-member'})
    for (const member of indexed) if (!existsSync(path.join(directory, member))) errors.push({archive: path.relative(root, directory), member, reason: 'indexed-member-missing'})
  }
  return errors
}

function namingErrors(files) {
  return files.filter((file) => {
    if (!file.startsWith('docs/')) return false
    const name = path.posix.basename(file)
    return name !== 'README.md' && !/^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/u.test(name)
  }).map((file) => ({file, reason: 'invalid-document-name'}))
}

function localEntryResult(root, moduleDispositionsPath, sourceManifestPath) {
  if (!moduleDispositionsPath) return {hits: 0, errors: []}
  const payload = JSON.parse(readFileSync(path.join(root, moduleDispositionsPath), 'utf8'))
  const errors = []
  let hits = 0
  if (sourceManifestPath) {
    const source = JSON.parse(readFileSync(path.join(root, sourceManifestPath), 'utf8'))
    const expected = new Set((source.module_directories ?? []).map((module) => module.path))
    const observed = new Set()
    for (const module of payload.modules ?? []) {
      if (observed.has(module.path)) errors.push({path: module.path, reason: 'duplicate-module-disposition'})
      observed.add(module.path)
    }
    for (const modulePath of expected) if (!observed.has(modulePath)) errors.push({path: modulePath, reason: 'module-disposition-missing'})
    for (const modulePath of observed) if (!expected.has(modulePath)) errors.push({path: modulePath, reason: 'extra-module-disposition'})
    if (expected.size !== observed.size) errors.push({expected: expected.size, actual: observed.size, reason: 'module-disposition-cardinality-mismatch'})
  }
  const canonicalNames = new Set(['docs/README.md', 'docs/architecture.md', 'docs/testing.md', 'docs/contracts.md', 'docs/patch-manager.md', 'docs/shared-store.md', 'docs/platform-support.md'])
  for (const module of payload.modules ?? []) {
    const allowedDisposition = new Set(['requires-local-entry', 'covered-by-local-entry', 'covered-by-parent-entry', 'retired-generated-cache'])
    if (!allowedDisposition.has(module.disposition)) {
      errors.push({path: module.path, disposition: module.disposition, reason: 'unknown-module-disposition'})
      continue
    }
    if (module.disposition === 'retired-generated-cache') continue
    hits += 1
    const entry = module.canonical_entry
    if (entry === 'none' || !existsSync(path.join(root, entry))) {
      errors.push({path: module.path, entry, reason: 'required-local-entry-missing'})
      continue
    }
    const source = readFileSync(path.join(root, entry), 'utf8')
    const tree = parseMarkdown(source)
    const links = []
    visit(tree, (node) => {
      if (node.type === 'link' && node.url) links.push(resolveRepositoryPath(entry, node.url))
    })
    if (!canonicalNames.has(entry) && !links.some((target) => canonicalNames.has(target))) errors.push({path: module.path, entry, reason: 'canonical-link-missing'})
    const relativeModule = path.posix.relative(path.posix.dirname(entry), module.path)
    if (module.disposition === 'covered-by-parent-entry' && !source.includes(module.path) && !source.includes(relativeModule)) errors.push({path: module.path, entry, reason: 'parent-entry-does-not-name-module'})
    if (!/验证|测试|运行|verify|test/iu.test(source)) errors.push({path: module.path, entry, reason: 'verification-boundary-missing'})
    if (!/不证明|边界|风险|只读|不可|不得|provenance|histor/iu.test(source)) errors.push({path: module.path, entry, reason: 'risk-or-evidence-boundary-missing'})
  }
  return {hits, errors}
}

export function runLongTermChecks({root = ROOT, mode = 'worktree', retiredPaths = [], moduleDispositionsPath = null, sourceManifestPath = null}) {
  const files = markdownPaths(root)
  const documents = linksAndHeadings(root, files)
  const entryResult = localEntryResult(root, moduleDispositionsPath, sourceManifestPath)
  const result = {
    ok: false,
    mode,
    rules: [
      {rule_id: 'DOC-LINK-001', hits: [...documents.values()].reduce((sum, document) => sum + document.links.length, 0), errors: linkErrors({root, documents, retiredPaths})},
      {rule_id: 'DOC-NAV-001', hits: files.filter((file) => file.startsWith('docs/') && !file.includes('/archive-')).length, errors: navigationErrors(documents)},
      {rule_id: 'DOC-IDX-001', hits: files.filter((file) => file.includes('/archive-')).length, errors: archiveIndexErrors(root)},
      {rule_id: 'DOC-NAME-001', hits: files.length, errors: namingErrors(files)},
      {rule_id: 'DOC-ENTRY-001', hits: entryResult.hits, errors: entryResult.errors},
    ],
  }
  result.ok = result.rules.every((rule) => rule.errors.length === 0)
  return result
}

function main(argv) {
  const rootIndex = argv.indexOf('--root')
  const root = rootIndex === -1 ? ROOT : path.resolve(argv[rootIndex + 1])
  const moduleIndex = argv.indexOf('--module-dispositions')
  const sourceIndex = argv.indexOf('--source-manifest')
  const result = runLongTermChecks({root, moduleDispositionsPath: moduleIndex === -1 ? null : argv[moduleIndex + 1], sourceManifestPath: sourceIndex === -1 ? null : argv[sourceIndex + 1]})
  result.ok = result.rules.every((rule) => rule.errors.length === 0)
  if (argv.includes('--json')) console.log(JSON.stringify(result, null, 2))
  else for (const rule of result.rules) for (const error of rule.errors) console.error(`${rule.rule_id}: ${JSON.stringify(error)}`)
  if (!result.ok) process.exitCode = 1
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invoked) main(process.argv.slice(2))
