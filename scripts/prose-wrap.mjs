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
const STRUCTURAL = /^(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|>|\||```|~~~|[-═─]{3,}|[_a-z][\w-]*:\s+\S|(?:TODO|NOTE|WARNING|IMPORTANT)\b)/u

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
  for (const comment of comments) {
    if (comment.type !== 'Block' || !comment.value.includes('\n')) continue
    const lines = comment.value.split(/\r?\n/)
    let cursor = comment.start + 2
    for (let index = 0; index < lines.length - 1; index++) {
      const previous = lines[index].replace(/^\s*\*?\s?/, '').trim()
      const next = lines[index + 1].replace(/^\s*\*?\s?/, '').trim()
      const newline = source.indexOf('\n', cursor)
      if (newline === -1 || newline >= comment.end) break
      const nextPrefix = lines[index + 1].match(/^\s*\*?\s?/)?.[0] ?? ''
      const jsdocStructure = /^@\w+\b/.test(previous) || /^@\w+\b/.test(next) || (!previous || !next)
      findings.push({
        file,
        kind: 'js-block-comment-break',
        category: jsdocStructure ? 'structural' : classifyBreak(previous, next),
        line: lineNumber(source, newline),
        previous,
        next,
        start: newline,
        end: newline + 1 + nextPrefix.length,
        replacement: ' ',
      })
      cursor = newline + 1
    }
  }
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

export function analyzePython(file, source) {
  const output = execFileSync('python3', [path.join(ROOT, 'scripts/prose-wrap-python.py')], {
    cwd: ROOT,
    encoding: 'utf8',
    input: JSON.stringify({ file, source }),
  })
  return JSON.parse(output)
}

export function analyzeShell(file, source) {
  const output = execFileSync('python3', [path.join(ROOT, 'scripts/prose-wrap-shell.py')], {
    cwd: ROOT,
    encoding: 'utf8',
    input: JSON.stringify({ file, source }),
  })
  return JSON.parse(output)
}

function replacementFor(previous, next) {
  const leftText = previous.trimEnd()
  const rightText = next.trimStart()
  const left = leftText.at(-1) ?? ''
  const right = rightText.at(0) ?? ''
  const cjkOrPunctuation = /[㐀-鿿，。；：！？、（）「」『』【】《》]/u
  // Markdown markers do not create a word boundary in Chinese prose: `中文`、**强调**、[链接] should stay adjacent. Strip only edge markers for the spacing decision; source bytes remain intact.
  const leftVisible = leftText.replace(/(?:\*\*|__|`+|\]|\))$/u, '').at(-1) ?? left
  const rightVisible = rightText.replace(/^(?:\*\*|__|`+|\[)/u, '').at(0) ?? right
  const cjkTouchesMarker = cjkOrPunctuation.test(left) && /^(?:\*\*|__|`+|\[)/u.test(rightText)
    || cjkOrPunctuation.test(right) && /(?:\*\*|__|`+|\]|\))$/u.test(leftText)
  return cjkTouchesMarker || cjkOrPunctuation.test(leftVisible) && cjkOrPunctuation.test(rightVisible) ? '' : ' '
}

export function applyFixes(source, findings) {
  const edits = findings.filter((finding) => finding.category === 'fix').sort((left, right) => right.start - left.start)
  let output = source
  for (const edit of edits) {
    const replacement = replacementFor(edit.previous, edit.next)
    output = output.slice(0, edit.start) + replacement + output.slice(edit.end)
  }
  return output
}

export function trackedFiles() {
  const rosterPath = path.join(ROOT, 'exp/prose-wrap/tracked-files.json')
  const roster = JSON.parse(readFileSync(rosterPath, 'utf8')).files
  try {
    const gitFiles = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim().split('\n').filter(Boolean)
    const expected = [...roster].sort()
    const actual = [...gitFiles].sort()
    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
      const missing = expected.filter((file) => !new Set(actual).has(file))
      const added = actual.filter((file) => !new Set(expected).has(file))
      throw new Error(`tracked-file roster drift: missing=[${missing.join(', ')}] added=[${added.join(', ')}]`)
    }
    return gitFiles
  } catch (caught) {
    // `git archive` intentionally has no .git directory. Only that objective condition may fall back to the committed roster; real roster drift and other git errors stay fail-loud.
    if (caught.message?.startsWith('tracked-file roster drift:')) throw caught
    return roster
  }
}

function scopeConfig() {
  return JSON.parse(readFileSync(path.join(ROOT, 'exp/prose-wrap/scope.json'), 'utf8'))
}

function matchesPrefix(file, prefixes) {
  return prefixes.some((prefix) => file.startsWith(prefix))
}

export function classifyTrackedFile(file, config = scopeConfig()) {
  if (config.task_support_paths.includes(file)) return 'task-support-source-or-config'
  // Generator source under a golden directory is developer source, not the generated artifact itself.
  if (config.editable_override_paths.includes(file)) return 'editable-prose-source'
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

export function compareImmutableHashes(baseline, current) {
  const mismatches = []
  for (const [file, digest] of Object.entries(baseline)) {
    if (current[file] !== digest) mismatches.push({ file, expected: digest, actual: current[file] ?? null })
  }
  // Newly tracked immutable data is not silently accepted: it has no reviewed baseline yet.
  for (const [file, digest] of Object.entries(current)) {
    if (!(file in baseline)) mismatches.push({ file, expected: null, actual: digest })
  }
  return mismatches
}

export function verifyImmutableBaseline() {
  const baselinePath = path.join(ROOT, 'exp/prose-wrap/immutable-baseline.json')
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8')).hashes
  return compareImmutableHashes(baseline, immutableHashes())
}

function analyzerFor(file) {
  if (file.endsWith('.md')) return analyzeMarkdown
  if (/\.(?:mjs|cjs|js|jsx)$/.test(file)) return analyzeJavaScript
  if (file.endsWith('.py')) return analyzePython
  if (file.endsWith('.sh')) return analyzeShell
  return null
}

function isAnalyzable(file) {
  return analyzerFor(file) != null
}

export function fingerprintFindings(findings) {
  const seen = new Map()
  return findings.map((finding) => {
    const base = [finding.file, finding.kind, finding.previous, finding.next].join('\u0000')
    const occurrence = seen.get(base) ?? 0
    seen.set(base, occurrence + 1)
    return { ...finding, occurrence, fingerprint: `${base}\u0000${occurrence}` }
  })
}

function residualLedger() {
  const files = [
    'docs/prose-wrap-markdown-residuals.json',
    'docs/prose-wrap-js-residuals.json',
    'docs/prose-wrap-python-residuals.json',
  ]
  return files.flatMap((file) => {
    const absolute = path.join(ROOT, file)
    try {
      const payload = JSON.parse(readFileSync(absolute, 'utf8'))
      const entries = Array.isArray(payload) ? payload : payload.entries ?? payload.residuals
      const defaultKind = file.includes('markdown') ? 'markdown-soft-break' : null
      return entries.map((entry) => {
        const normalizedKind = {
          'line-comment-break': 'js-line-comment-break',
          'python-comment': 'python-line-comment-break',
          'python-docstring': 'python-docstring-break',
          'shell-comment': 'shell-comment-break',
        }[entry.kind] ?? entry.kind ?? defaultKind
        // Python ledger occurrences are human-facing 1-based indexes for duplicate fingerprints; all current fingerprints are unique, so normalize their first occurrence to the checker's 0.
        const occurrence = file.includes('python') && Number.isInteger(entry.occurrence) ? entry.occurrence - 1 : entry.occurrence
        const previous = normalizedKind === 'python-docstring-break'
          ? entry.previous.replace(/^(?:[rubf]*)?(?:"""|''')/i, '').replace(/(?:"""|''')$/, '')
          : entry.previous
        const next = normalizedKind === 'python-docstring-break'
          ? entry.next.replace(/^(?:[rubf]*)?(?:"""|''')/i, '').replace(/(?:"""|''')$/, '')
          : entry.next
        // Python report fingerprints import rows (including their inline noqa); tokenizer findings only expose the comment token. Normalize both to the comment payload without weakening the parser.
        const normalizePythonComment = (value) => value.includes(' # ')
          ? value.slice(value.indexOf(' # ') + 3)
          : value.replace(/^#\s?/, '')
        const normalizedPrevious = normalizedKind === 'python-line-comment-break' ? normalizePythonComment(previous) : previous
        const normalizedNext = normalizedKind === 'python-line-comment-break' ? normalizePythonComment(next) : next
        return { ...entry, kind: normalizedKind, previous: normalizedPrevious, next: normalizedNext, occurrence, ledger: file }
      })
    } catch (caught) {
      if (caught.code === 'ENOENT') return []
      throw caught
    }
  })
}

export function applyResidualLedger(findings, residuals = residualLedger()) {
  const fingerprinted = fingerprintFindings(findings)
  const byFingerprint = new Map()
  const occurrencesByBase = new Map()
  for (const entry of residuals) {
    const occurrence = entry.occurrence ?? 0
    const base = [entry.file, entry.kind, entry.previous, entry.next].join('\u0000')
    const fingerprint = `${base}\u0000${occurrence}`
    if (byFingerprint.has(fingerprint)) throw new Error(`duplicate residual fingerprint: ${fingerprint}`)
    const occurrences = occurrencesByBase.get(base) ?? []
    occurrences.push(occurrence)
    occurrencesByBase.set(base, occurrences)
    byFingerprint.set(fingerprint, entry)
  }
  for (const [base, occurrences] of occurrencesByBase) {
    const sorted = [...occurrences].sort((left, right) => left - right)
    if (sorted.some((value, index) => value !== index)) {
      throw new Error(`non-contiguous residual occurrences for ${base}: [${sorted.join(', ')}]`)
    }
  }
  const used = new Set()
  const reconciled = fingerprinted.map((finding) => {
    const residual = byFingerprint.get(finding.fingerprint)
    if (!residual) return finding
    used.add(finding.fingerprint)
    return { ...finding, category: residual.category, reason: residual.reason, ledger: residual.ledger }
  })
  const stale = [...byFingerprint.entries()]
    .filter(([fingerprint]) => !used.has(fingerprint))
    .map(([, entry]) => entry)
  const unledgered = reconciled.filter((finding) => finding.category !== 'fix' && !finding.ledger)
  return { findings: reconciled, stale, unledgered }
}

export function analyzeRepository() {
  const findings = []
  const inventory = scopeInventory()
  for (const { file, category } of inventory.entries) {
    // Task-support source is protected from bulk --fix, but never exempt from --check. The checker must obey the same prose rule it enforces on the rest of the repository.
    if (category !== 'editable-prose-source' && !(category === 'task-support-source-or-config' && isAnalyzable(file))) continue
    const analyze = analyzerFor(file)
    if (!analyze) continue
    const source = readFileSync(path.join(ROOT, file), 'utf8')
    findings.push(...analyze(file, source))
  }
  return applyResidualLedger(findings)
}

function main() {
  const command = process.argv[2] ?? '--check'
  const analyzed = analyzeRepository()
  const findings = analyzed.findings
  const blocking = findings.filter((finding) => finding.category === 'fix')
  const advisory = findings.filter((finding) => finding.category !== 'fix')
  const staleResiduals = analyzed.stale
  const unledgered = analyzed.unledgered
  const immutableMismatches = verifyImmutableBaseline()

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
    console.log(JSON.stringify({ blocking, advisory, unledgered, staleResiduals, immutableMismatches }, null, 2))
    return
  }

  for (const mismatch of immutableMismatches) {
    console.error(`${mismatch.file}: immutable hash mismatch: expected=${mismatch.expected} actual=${mismatch.actual}`)
  }
  for (const residual of staleResiduals) {
    console.error(`${residual.ledger ?? 'residual-ledger'}: stale residual: ${residual.file}: ${residual.previous} ⏎ ${residual.next}`)
  }
  for (const finding of unledgered) {
    console.error(`${finding.file}:${finding.line}: unledgered ${finding.category}: ${finding.previous} ⏎ ${finding.next}`)
  }
  for (const finding of blocking) {
    console.error(`${finding.file}:${finding.line}: ${finding.kind}: ${finding.previous} ⏎ ${finding.next}`)
  }
  console.error(`${blocking.length} blocking hard wraps; ${advisory.length} advisory/structural breaks; ${unledgered.length} unledgered; ${staleResiduals.length} stale residuals; ${immutableMismatches.length} immutable mismatches`)
  if (blocking.length > 0 || unledgered.length > 0 || staleResiduals.length > 0 || immutableMismatches.length > 0) process.exitCode = 1
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invoked) main()
