#!/usr/bin/env bun
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Parser } from 'acorn'
import jsx from 'acorn-jsx'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

const ROOT = path.resolve(import.meta.dir, '..')
const AcornJsx = Parser.extend(jsx())
const SENTENCE_END = /(?:[。！？.!?][”’"')）】》]?)$/u
const STRUCTURAL = /^(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|>|\||```|~~~|[-═─]{3,}|(?:TODO|NOTE|WARNING|IMPORTANT)\b)/u

function lineStart(source, offset) {
  return source.lastIndexOf('\n', offset - 1) + 1
}

function lineEnd(source, offset) {
  const found = source.indexOf('\n', offset)
  return found === -1 ? source.length : found
}

function lineNumber(source, offset) {
  let line = 1
  for (let index = 0; index < offset; index++) if (source.charCodeAt(index) === 10) line++
  return line
}

function stripMarkdownPrefix(line) {
  return line
    .replace(/^\s*>\s?/, '')
    .replace(/^\s*(?:[-*+] |\d+[.)] )/, '')
    .trim()
}

function stripCommentPrefix(line) {
  return line.replace(/^\s*(?:\/\/|#|\*)\s?/, '').trim()
}

export function classifyBreak(previous, next) {
  const left = previous.trim()
  const right = next.trim()
  if (!left || !right) return 'structural'
  if (STRUCTURAL.test(left) || STRUCTURAL.test(right)) return 'structural'
  if (SENTENCE_END.test(left)) return 'intentional-boundary'
  return 'fix'
}

function visit(node, callback) {
  callback(node)
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach((child) => child && typeof child === 'object' && visit(child, callback))
    else if (value && typeof value === 'object' && typeof value.type === 'string') visit(value, callback)
  }
}

function markdownReplacement(source, newline) {
  const previousStart = lineStart(source, newline)
  const nextEnd = lineEnd(source, newline + 1)
  const previousLine = source.slice(previousStart, newline)
  const nextLine = source.slice(newline + 1, nextEnd)
  let continuation = nextLine.match(/^\s*>\s?/)?.[0]
  if (continuation == null) continuation = nextLine.match(/^\s+/)?.[0] ?? ''
  return {
    previous: stripMarkdownPrefix(previousLine),
    next: stripMarkdownPrefix(nextLine),
    start: newline,
    end: newline + 1 + continuation.length,
    replacement: ' ',
  }
}

export function analyzeMarkdown(file, source) {
  const parser = unified().use(remarkParse).use(remarkGfm)
  const tree = parser.parse(source)
  const findings = []
  visit(tree, (node) => {
    if (node.type !== 'paragraph' || !node.position) return
    const start = node.position.start.offset
    const end = node.position.end.offset
    for (let offset = source.indexOf('\n', start); offset !== -1 && offset < end; offset = source.indexOf('\n', offset + 1)) {
      if (source.slice(Math.max(start, offset - 2), offset) === '  ' || source[offset - 1] === '\\') continue
      const edit = markdownReplacement(source, offset)
      const category = classifyBreak(edit.previous, edit.next)
      findings.push({
        file,
        kind: 'markdown-soft-break',
        category,
        line: lineNumber(source, offset),
        ...edit,
      })
    }
  })
  return findings
}

function parseJavaScript(file, source) {
  const comments = []
  const Impl = file.endsWith('.jsx') ? AcornJsx : Parser
  Impl.parse(source, {
    allowHashBang: true,
    ecmaVersion: 'latest',
    locations: true,
    onComment: comments,
    sourceType: 'module',
  })
  return comments
}

export function analyzeJavaScript(file, source) {
  const comments = parseJavaScript(file, source)
  const findings = []
  for (let index = 0; index < comments.length - 1; index++) {
    const left = comments[index]
    const right = comments[index + 1]
    if (left.type !== 'Line' || right.type !== 'Line') continue
    const between = source.slice(left.end, right.start)
    if (!/^\r?\n\s*$/.test(between)) continue
    const category = classifyBreak(left.value, right.value)
    findings.push({
      file,
      kind: 'js-line-comment-break',
      category,
      line: left.loc.end.line,
      previous: left.value.trim(),
      next: right.value.trim(),
      start: left.end,
      end: right.start + 2 + (/^\s/.test(right.value) ? 1 : 0),
      replacement: ' ',
    })
  }
  return findings
}

export function applyFixes(source, findings) {
  const edits = findings.filter((finding) => finding.category === 'fix').sort((left, right) => right.start - left.start)
  let output = source
  for (const edit of edits) output = output.slice(0, edit.start) + edit.replacement + output.slice(edit.end)
  return output
}

export function trackedFiles() {
  return execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).trim().split('\n').filter(Boolean)
}

function scopeConfig() {
  return JSON.parse(readFileSync(path.join(ROOT, 'exp/prose-wrap/scope.json'), 'utf8'))
}

function matchesPrefix(file, prefixes) {
  return prefixes.some((prefix) => file.startsWith(prefix))
}

export function classifyTrackedFile(file, config = scopeConfig()) {
  if (config.task_support_paths.includes(file)) return 'task-support-source-or-config'
  if (config.protocol_or_golden_paths.includes(file) || matchesPrefix(file, config.protocol_or_golden_prefixes)) {
    return 'protocol-or-golden-excluded'
  }
  if (config.third_party_paths.includes(file)) return 'third-party-excluded'
  const extension = path.extname(file)
  const editableRoot = config.editable_root_paths.includes(file)
  const editableTree = matchesPrefix(file, config.editable_prefixes)
  if ((editableRoot || editableTree) && config.editable_extensions.includes(extension)) return 'editable-prose-source'
  return 'non-text-excluded'
}

export function scopeInventory(files = trackedFiles()) {
  const config = scopeConfig()
  const entries = files.map((file) => ({ file, category: classifyTrackedFile(file, config) }))
  const counts = Object.fromEntries(config.category_priority.map((category) => [category, 0]))
  for (const entry of entries) counts[entry.category] = (counts[entry.category] ?? 0) + 1
  return { entries, counts }
}

export function immutableHashes(inventory = scopeInventory()) {
  const immutable = new Set([
    'protocol-or-golden-excluded',
    'generated-artifact-excluded',
    'third-party-excluded',
    'non-text-excluded',
  ])
  return Object.fromEntries(inventory.entries
    .filter((entry) => immutable.has(entry.category))
    .map(({ file }) => [file, createHash('sha256').update(readFileSync(path.join(ROOT, file))).digest('hex')]))
}

function analyzerFor(file) {
  if (file.endsWith('.md')) return analyzeMarkdown
  if (/\.(?:mjs|cjs|js|jsx)$/.test(file)) return analyzeJavaScript
  return null
}

export function analyzeRepository() {
  const findings = []
  const inventory = scopeInventory()
  for (const { file, category } of inventory.entries) {
    if (category !== 'editable-prose-source') continue
    const analyze = analyzerFor(file)
    if (!analyze) continue
    const source = readFileSync(path.join(ROOT, file), 'utf8')
    findings.push(...analyze(file, source))
  }
  return findings
}

function main() {
  const command = process.argv[2] ?? '--check'
  const findings = analyzeRepository()
  const blocking = findings.filter((finding) => finding.category === 'fix')
  const advisory = findings.filter((finding) => finding.category !== 'fix')

  if (command === '--fix') {
    const byFile = new Map()
    for (const finding of blocking) {
      const list = byFile.get(finding.file) ?? []
      list.push(finding)
      byFile.set(finding.file, list)
    }
    for (const [file, edits] of byFile) {
      const absolute = path.join(ROOT, file)
      const source = readFileSync(absolute, 'utf8')
      writeFileSync(absolute, applyFixes(source, edits))
    }
    console.log(`fixed ${blocking.length} hard wraps across ${byFile.size} files; ${advisory.length} advisory boundaries retained`)
    return
  }

  if (command === '--json') {
    console.log(JSON.stringify({ blocking, advisory }, null, 2))
    return
  }

  for (const finding of blocking) {
    console.error(`${finding.file}:${finding.line}: ${finding.kind}: ${finding.previous} ⏎ ${finding.next}`)
  }
  console.error(`${blocking.length} blocking hard wraps; ${advisory.length} advisory/structural breaks`)
  if (blocking.length > 0) process.exitCode = 1
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invoked) main()
