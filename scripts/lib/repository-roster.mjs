import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import path from 'node:path'

function readRoster(rosterPath) {
  return JSON.parse(readFileSync(rosterPath, 'utf8')).files
}

function gitPaths(root, args) {
  const output = execFileSync('git', args, {cwd: root, encoding: 'utf8'}).trim()
  return output ? output.split('\n').filter(Boolean) : []
}

export function assertRosterMatches({expected, actual, label}) {
  const expectedSet = new Set(expected)
  const actualSet = new Set(actual)
  const missing = expected.filter((file) => !actualSet.has(file))
  const added = actual.filter((file) => !expectedSet.has(file))
  if (missing.length || added.length) throw new Error(`${label} drift: missing=[${missing.join(', ')}] added=[${added.join(', ')}]`)
}

export function trackedFiles({root, mode, rosterPath}) {
  const roster = readRoster(rosterPath)
  if (mode === 'archive') return roster
  if (mode === 'worktree') {
    const files = gitPaths(root, ['ls-files'])
    assertRosterMatches({expected: roster, actual: files, label: 'tracked-file roster'})
    return files
  }
  if (mode === 'index') return gitPaths(root, ['ls-files', '--cached'])
  throw new Error(`unsupported roster mode: ${mode}`)
}

export function indexFiles({root}) {
  return gitPaths(root, ['diff', '--cached', '--name-only', '--diff-filter=ACDMRTUXB'])
}

export function indexChangePaths({root}) {
  const output = execFileSync('git', ['diff', '--cached', '--name-status', '-z', '--diff-filter=ACDMRTUXB'], {cwd: root})
  const fields = output.toString('utf8').split('\0').filter(Boolean)
  const paths = []
  for (let index = 0; index < fields.length;) {
    const status = fields[index++]
    if (/^[RC]/u.test(status)) paths.push(fields[index++], fields[index++])
    else paths.push(fields[index++])
  }
  return [...new Set(paths)].sort()
}

export function indexChanges({root}) {
  const output = execFileSync('git', ['diff', '--cached', '--name-status', '-z', '--diff-filter=ACDMRTUXB'], {cwd: root})
  const fields = output.toString('utf8').split('\0').filter(Boolean)
  const changes = []
  for (let index = 0; index < fields.length;) {
    const status = fields[index++]
    if (/^[RC]/u.test(status)) changes.push({status, source: fields[index++], target: fields[index++]})
    else changes.push({status, path: fields[index++]})
  }
  return changes
}

export function classifyTrackedFile(file, config) {
  if (config.task_support_paths?.includes(file)) return 'task-support-source-or-config'
  if (config.editable_override_paths?.includes(file)) return 'editable-prose-source'
  if (config.protocol_or_golden_paths?.includes(file) || config.protocol_or_golden_prefixes?.some((prefix) => file.startsWith(prefix))) return 'protocol-or-golden-excluded'
  if (config.third_party_paths?.includes(file)) return 'third-party-excluded'
  const extension = path.extname(file)
  const rootEditable = config.editable_root_paths?.includes(file)
  const treeEditable = config.editable_prefixes?.some((prefix) => file.startsWith(prefix))
  if ((rootEditable || treeEditable) && config.editable_extensions?.includes(extension)) return 'editable-prose-source'
  return 'non-text-excluded'
}

export function scopeInventory({files, config}) {
  const entries = files.map((file) => ({file, category: classifyTrackedFile(file, config)}))
  const counts = {}
  for (const entry of entries) counts[entry.category] = (counts[entry.category] ?? 0) + 1
  return {entries, counts}
}
