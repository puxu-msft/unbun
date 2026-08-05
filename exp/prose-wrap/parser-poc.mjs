#!/usr/bin/env bun
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { Parser } from 'acorn'
import jsx from 'acorn-jsx'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

const ROOT = path.resolve(import.meta.dir, '../..')
const tracked = (...patterns) => execFileSync('git', ['ls-files', ...patterns], { cwd: ROOT, encoding: 'utf8' }).trim().split('\n').filter(Boolean)

function visit(node, callback) {
  callback(node)
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach((child) => child && typeof child === 'object' && visit(child, callback))
    else if (value && typeof value === 'object' && typeof value.type === 'string') visit(value, callback)
  }
}

function markdown() {
  const parser = unified().use(remarkParse).use(remarkGfm)
  const results = []
  for (const file of tracked('*.md')) {
    const source = readFileSync(path.join(ROOT, file), 'utf8')
    const tree = parser.parse(source)
    let paragraphs = 0
    let softBreaks = 0
    visit(tree, (node) => {
      if (node.type !== 'paragraph' || !node.position) return
      paragraphs++
      const text = source.slice(node.position.start.offset, node.position.end.offset)
      softBreaks += (text.match(/(?<! {2})\n/g) ?? []).length
    })
    results.push({ file, paragraphs, softBreaks })
  }
  return results
}

function javascript() {
  const AcornJsx = Parser.extend(jsx())
  const results = []
  for (const file of tracked('*.mjs', '*.js', '*.cjs', '*.jsx')) {
    const source = readFileSync(path.join(ROOT, file), 'utf8')
    const comments = []
    let error = null
    try {
      const Impl = file.endsWith('.jsx') ? AcornJsx : Parser
      Impl.parse(source, {
        allowHashBang: true,
        ecmaVersion: 'latest',
        locations: true,
        onComment: comments,
        sourceType: 'module',
      })
    } catch (caught) {
      error = String(caught.message)
    }
    results.push({ file, parser: 'acorn', comments: comments.length, error })
  }
  return results
}

const markdownResults = markdown()
const javascriptResults = javascript()
console.log(JSON.stringify({
  markdown: {
    files: markdownResults.length,
    failed: 0,
    paragraphs: markdownResults.reduce((sum, result) => sum + result.paragraphs, 0),
    softBreaks: markdownResults.reduce((sum, result) => sum + result.softBreaks, 0),
  },
  javascript: {
    files: javascriptResults.length,
    failed: javascriptResults.filter((result) => result.error),
    acorn: javascriptResults.filter((result) => result.parser === 'acorn' && !result.error).length,
    comments: javascriptResults.reduce((sum, result) => sum + result.comments, 0),
  },
}, null, 2))
