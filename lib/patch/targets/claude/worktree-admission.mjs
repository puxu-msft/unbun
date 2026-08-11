import { buf, createSiteFeature, skipIdentifier } from './site-grammar.mjs'

const NAME_EMPTY_ANCHOR = buf('and dashes`)}}function ')
const NAME_EMPTY_CLEAN = buf('!')
const NAME_EMPTY_PATCHED = buf(' ')
const MANAGED_ROOT_ANCHOR = buf('} cannot be a worktree managed by Claude Code.')
const MANAGED_ROOT_CLEAN = buf('helper(repo)')
const MANAGED_ROOT_PATCHED = buf('repo||helper')
const MANAGED_ANCHOR = buf('}. Switching from this session is limited to worktrees managed by Claude Code (created under .claude/worktrees/ of this repository).')
const MANAGED_CLEAN = buf('startsWith')
const MANAGED_PATCHED = buf('valueOf   ')
const PERMISSION_ANCHOR = buf('a model-supplied worktree outside .claude/worktrees/')
const PERMISSION_CLEAN = buf('!')
const PERMISSION_PATCHED = buf(' ')
const PROMPT_ANCHOR = buf(' of the same repository, and from a pinned agent the switch only affects this agent, not the parent session.')
const PROMPT_CLEAN = Buffer.from(String.raw`must be a worktree under \`.claude/worktrees/\``, 'latin1')
const PROMPT_PATCHED = buf('may be any Git-registered linked worktree      ')
const GIT_TARGET_ANCHOR = buf('redirects git to the shared checkout via ${')
const GIT_TARGET_CLEAN = buf('guard(d,w)')
const GIT_TARGET_PATCHED = buf('guard(w,w)')
// 锚点必须带上 `: cwd=${`：模板字面量在 bun 的字符串表里是分段存储的，不含插值标记，因此这一段只在真正的源码中出现，可排除字符串表里的同文副本。
const SHELL_EXEC_ANCHOR = buf('blocked shell exec: command redirects git into the shared checkout: cwd=${')
const SHELL_EXEC_CLEAN = buf('if(v)')
const SHELL_EXEC_PATCHED = buf('if(0)')

// 与 `<verdict>` 等长的恒假表达式。取反次数的奇偶决定真假：偶数次取反接 `0`，奇数次接 `1`。
function alwaysFalse(length) {
  if (length < 1) return null
  const negations = length - 1
  return '!'.repeat(negations) + (negations % 2 === 1 ? '1' : '0')
}

function replaceUnique(text, from, to) {
  const offset = text.indexOf(from)
  if (offset === -1 || text.indexOf(from, offset + from.length) !== -1) return null
  return text.slice(0, offset) + to + text.slice(offset + from.length)
}

function parseNameEmpty(bytes, anchorOffset) {
  const lower = Math.max(0, anchorOffset - 900)
  const functionOffset = bytes.lastIndexOf(buf('function '), anchorOffset)
  if (functionOffset < lower) return null
  const functionNameStart = functionOffset + buf('function ').length
  const functionNameEnd = skipIdentifier(bytes, functionNameStart, anchorOffset)
  if (functionNameEnd === -1 || bytes[functionNameEnd] !== 0x28) return null
  const parameterStart = functionNameEnd + 1
  const parameterEnd = skipIdentifier(bytes, parameterStart, anchorOffset)
  if (parameterEnd === -1 || parameterEnd - parameterStart !== 1 || bytes[parameterEnd] !== 0x29 || bytes[parameterEnd + 1] !== 0x7b) return null
  const parameter = bytes.subarray(parameterStart, parameterEnd)

  const loopOffset = bytes.indexOf(buf('for(let '), parameterEnd + 2, anchorOffset)
  if (loopOffset === -1) return null
  const segmentStart = loopOffset + buf('for(let ').length
  const segmentEnd = skipIdentifier(bytes, segmentStart, anchorOffset)
  if (segmentEnd === -1) return null
  const segment = bytes.subarray(segmentStart, segmentEnd)
  const loopTail = Buffer.concat([buf(' of '), parameter, buf('.split("/")){')])
  if (!bytes.subarray(segmentEnd, segmentEnd + loopTail.length).equals(loopTail)) return null

  const dotClean = Buffer.concat([buf('if('), segment, buf('==="."||'), segment, buf('==="..")throw Error(')])
  const dotPatched = Buffer.concat([buf('if('), segment, buf('=="."||'), segment, buf('=="..")throw Error(')])
  const coreOffset = bytes.indexOf(buf('if('), segmentEnd + loopTail.length, anchorOffset)
  if (coreOffset === -1) return null
  const dotIsClean = bytes.subarray(coreOffset, coreOffset + dotClean.length).equals(dotClean)
  const dotIsPatched = bytes.subarray(coreOffset, coreOffset + dotPatched.length).equals(dotPatched)
  if (!dotIsClean && !dotIsPatched) return null

  const gitPrefix = Buffer.concat([buf('if('), segment, buf('.toLowerCase().replace(/\\.+$/,"")')])
  const gitOffset = bytes.indexOf(gitPrefix, coreOffset, anchorOffset)
  if (gitOffset === -1) return null
  const gitOperatorOffset = gitOffset + gitPrefix.length
  const gitClean = buf('===".git")throw Error(')
  const gitPatched = buf('==".git")throw Error(')
  const gitIsClean = bytes.subarray(gitOperatorOffset, gitOperatorOffset + gitClean.length).equals(gitClean)
  const gitIsPatched = bytes.subarray(gitOperatorOffset, gitOperatorOffset + gitPatched.length).equals(gitPatched)
  if (!gitIsClean && !gitIsPatched) return null

  const guardOffset = bytes.lastIndexOf(buf('if('), anchorOffset)
  if (guardOffset <= gitOperatorOffset) return null
  const cleanGuardPrefix = buf('if(!')
  const patchedGuardPrefix = Buffer.concat([buf('if('), parameter, buf('&&!')])
  const guardIsClean = bytes.subarray(guardOffset, guardOffset + cleanGuardPrefix.length).equals(cleanGuardPrefix)
  const guardIsPatched = bytes.subarray(guardOffset, guardOffset + patchedGuardPrefix.length).equals(patchedGuardPrefix)
  if (!guardIsClean && !guardIsPatched) return null
  const regexStart = guardOffset + (guardIsClean ? cleanGuardPrefix.length : patchedGuardPrefix.length)
  const regexEnd = skipIdentifier(bytes, regexStart, anchorOffset)
  if (regexEnd === -1) return null
  const regex = bytes.subarray(regexStart, regexEnd)
  const guardTail = Buffer.concat([buf('.test('), segment, buf('))throw Error(`Invalid worktree name "${'), parameter,
    buf('}": each "/"-separated segment must be non-empty and contain only letters, digits, dots, underscores, and dashes`)')])
  if (!bytes.subarray(regexEnd, regexEnd + guardTail.length).equals(guardTail)) return null

  const allClean = dotIsClean && gitIsClean && guardIsClean
  const allPatched = dotIsPatched && gitIsPatched && guardIsPatched
  if (!allClean && !allPatched) return null
  const observed = bytes.subarray(coreOffset, regexEnd).toString('latin1')
  const dotCleanText = Buffer.concat([segment, buf('==="."||'), segment, buf('===".."')]).toString('latin1')
  const dotPatchedText = Buffer.concat([segment, buf('=="."||'), segment, buf('==".."')]).toString('latin1')
  const gitCleanText = '===".git"'
  const gitPatchedText = '==".git"'
  const cleanGuardText = Buffer.concat([buf('if(!'), regex]).toString('latin1')
  const patchedGuardText = Buffer.concat([buf('if('), parameter, buf('&&!'), regex]).toString('latin1')
  let cleanText = observed
  let patchedText = observed
  if (allClean) {
    patchedText = replaceUnique(patchedText, dotCleanText, dotPatchedText)
    patchedText = patchedText === null ? null : replaceUnique(patchedText, gitCleanText, gitPatchedText)
    patchedText = patchedText === null ? null : replaceUnique(patchedText, cleanGuardText, patchedGuardText)
  } else {
    cleanText = replaceUnique(cleanText, dotPatchedText, dotCleanText)
    cleanText = cleanText === null ? null : replaceUnique(cleanText, gitPatchedText, gitCleanText)
    cleanText = cleanText === null ? null : replaceUnique(cleanText, patchedGuardText, cleanGuardText)
  }
  if (cleanText === null || patchedText === null) return null
  const clean = buf(cleanText)
  const patched = buf(patchedText)
  if (clean.length !== patched.length) return null
  return { coreOffset, clean, patched }
}

function parseManagedRoot(bytes, anchorOffset) {
  const lower = Math.max(0, anchorOffset - 700)
  const missing = bytes.lastIndexOf(buf(' does not exist, so '), anchorOffset)
  const templateOpen = missing === -1 ? -1 : bytes.lastIndexOf(buf('${'), missing)
  const templateClose = templateOpen === -1 ? -1 : bytes.indexOf(0x7d, templateOpen + 2)
  if (missing < lower || templateOpen < lower || templateClose === -1 || templateClose > missing) return null
  const managed = bytes.subarray(templateOpen + 2, templateClose)
  if (managed.length === 0 || skipIdentifier(managed, 0, managed.length) !== managed.length) return null
  const declaration = Buffer.concat([buf('let '), managed, buf('=')])
  const declarationOffset = bytes.lastIndexOf(declaration, templateOpen)
  if (declarationOffset < lower) return null
  const coreOffset = declarationOffset + declaration.length
  const firstEnd = skipIdentifier(bytes, coreOffset, templateOpen)
  if (firstEnd === -1) return null
  const first = bytes.subarray(coreOffset, firstEnd)
  let clean
  let patched
  if (bytes[firstEnd] === 0x28) {
    const secondEnd = skipIdentifier(bytes, firstEnd + 1, templateOpen)
    if (secondEnd === -1 || bytes[secondEnd] !== 0x29) return null
    const second = bytes.subarray(firstEnd + 1, secondEnd)
    clean = bytes.subarray(coreOffset, secondEnd + 1)
    patched = Buffer.concat([second, buf('||'), first])
  } else if (bytes[firstEnd] === 0x7c && bytes[firstEnd + 1] === 0x7c) {
    const secondEnd = skipIdentifier(bytes, firstEnd + 2, templateOpen)
    if (secondEnd === -1) return null
    const second = bytes.subarray(firstEnd + 2, secondEnd)
    clean = Buffer.concat([second, buf('('), first, buf(')')])
    patched = bytes.subarray(coreOffset, secondEnd)
  } else return null
  if (clean.length !== patched.length) return null
  const realpath = Buffer.concat([buf('.realpath('), managed, buf(')')])
  if (bytes.indexOf(realpath, coreOffset, templateOpen) === -1) return null
  return { coreOffset, clean, patched }
}

function parseManaged(bytes, anchorOffset) {
  const lower = Math.max(0, anchorOffset - 320)
  const cleanOffset = bytes.lastIndexOf(MANAGED_CLEAN, anchorOffset)
  const patchedOffset = bytes.lastIndexOf(MANAGED_PATCHED, anchorOffset)
  const coreOffset = Math.max(cleanOffset, patchedOffset)
  if (coreOffset < lower || bytes[coreOffset - 1] !== 0x2e) return null
  if (bytes[coreOffset + MANAGED_CLEAN.length] !== 0x28) return null
  const condition = bytes.lastIndexOf(buf('if(!'), coreOffset)
  if (condition < lower) return null
  const throwing = bytes.indexOf(buf('throw new '), coreOffset, anchorOffset)
  if (throwing === -1) return null
  return { coreOffset }
}

function parsePermission(bytes, anchorOffset) {
  const lower = Math.max(0, anchorOffset - 1_600)
  const method = bytes.lastIndexOf(buf('async checkPermissions('), anchorOffset)
  if (method < lower) return null
  const branch = bytes.indexOf(buf('if('), method, anchorOffset)
  if (branch === -1) return null
  const coreOffset = branch + 3
  if (bytes[coreOffset] !== PERMISSION_CLEAN[0] && bytes[coreOffset] !== PERMISSION_PATCHED[0]) return null
  const receiverStart = coreOffset + 1
  const receiverEnd = skipIdentifier(bytes, receiverStart, anchorOffset)
  if (receiverEnd === -1) return null
  const tail = buf('.path)return{behavior:"allow"')
  if (!bytes.subarray(receiverEnd, receiverEnd + tail.length).equals(tail)) return null
  return { coreOffset }
}

function parsePrompt(_bytes, anchorOffset) {
  const coreOffset = anchorOffset - PROMPT_CLEAN.length
  return coreOffset < 0 ? null : { coreOffset }
}

function parseGitExplicitTarget(bytes, anchorOffset) {
  const lower = Math.max(0, anchorOffset - 220)
  const loopOffset = bytes.lastIndexOf(buf('for(let{flag:'), anchorOffset)
  if (loopOffset < lower) return null
  const flagStart = loopOffset + buf('for(let{flag:').length
  const flagEnd = skipIdentifier(bytes, flagStart, anchorOffset)
  if (flagEnd === -1 || !bytes.subarray(flagEnd, flagEnd + 5).equals(buf(',dir:'))) return null
  const dirStart = flagEnd + 5
  const dirEnd = skipIdentifier(bytes, dirStart, anchorOffset)
  if (dirEnd === -1 || !bytes.subarray(dirEnd, dirEnd + 3).equals(buf('}of'))) return null
  const conditionOffset = bytes.indexOf(buf(')if('), dirEnd, anchorOffset)
  if (conditionOffset === -1) return null
  const coreOffset = conditionOffset + 4
  const guardEnd = skipIdentifier(bytes, coreOffset, anchorOffset)
  if (guardEnd === -1 || bytes[guardEnd] !== 0x28) return null
  const guard = bytes.subarray(coreOffset, guardEnd)
  const firstStart = guardEnd + 1
  const firstEnd = skipIdentifier(bytes, firstStart, anchorOffset)
  if (firstEnd === -1 || bytes[firstEnd] !== 0x2c) return null
  const secondStart = firstEnd + 1
  const secondEnd = skipIdentifier(bytes, secondStart, anchorOffset)
  if (secondEnd === -1 || bytes[secondEnd] !== 0x29) return null
  const dir = bytes.subarray(dirStart, dirEnd)
  const first = bytes.subarray(firstStart, firstEnd)
  const worktree = bytes.subarray(secondStart, secondEnd)
  const clean = Buffer.concat([guard, buf('('), dir, buf(','), worktree, buf(')')])
  const patched = Buffer.concat([guard, buf('('), worktree, buf(','), worktree, buf(')')])
  if (!first.equals(dir) && !first.equals(worktree)) return null
  if (clean.length !== patched.length) return null
  return { coreOffset, clean, patched }
}

// `if(<verdict>)` 里的标识符会被恒假表达式覆盖，因此它不能从站点自身恢复。解析器改从紧邻且从不被改写的 `let <verdict>=r==="bash"?` 声明取回该名字，reverse 才能逐字节还原。
function parseShellExecGuard(bytes, anchorOffset) {
  const lower = Math.max(0, anchorOffset - 320)
  const markerOffset = bytes.lastIndexOf(buf(':null;if('), anchorOffset)
  if (markerOffset < lower) return null
  const coreOffset = markerOffset + buf(':null;').length

  const declarationEnd = bytes.lastIndexOf(buf('=r==="bash"?'), markerOffset)
  if (declarationEnd < lower) return null
  let identifierStart = declarationEnd
  while (identifierStart > lower && /[A-Za-z0-9_$]/.test(String.fromCharCode(bytes[identifierStart - 1]))) identifierStart--
  if (identifierStart === declarationEnd || identifierStart < 4) return null
  if (!bytes.subarray(identifierStart - 4, identifierStart).equals(buf('let '))) return null
  const verdict = bytes.subarray(identifierStart, declarationEnd)

  const falsey = alwaysFalse(verdict.length)
  if (falsey === null) return null
  const clean = Buffer.concat([buf('if('), verdict, buf(')')])
  const patched = Buffer.concat([buf('if('), buf(falsey), buf(')')])
  if (clean.length !== patched.length) return null

  // 拒绝分支的形状必须是 `if(<verdict>)return <log>(`；否则锚点落在别处，不可改写。
  const tail = bytes.subarray(coreOffset + clean.length, coreOffset + clean.length + 7)
  if (!tail.equals(buf('return '))) return null
  return { coreOffset, clean, patched }
}

const SITES = [
  {
    kind: 'name-empty-normalization',
    essential: true,
    anchor: NAME_EMPTY_ANCHOR,
    clean: NAME_EMPTY_CLEAN,
    patched: NAME_EMPTY_PATCHED,
    parse: parseNameEmpty,
  },
  {
    kind: 'managed-root-fallback',
    essential: true,
    anchor: MANAGED_ROOT_ANCHOR,
    clean: MANAGED_ROOT_CLEAN,
    patched: MANAGED_ROOT_PATCHED,
    parse: parseManagedRoot,
  },
  {
    kind: 'managed-location',
    essential: true,
    anchor: MANAGED_ANCHOR,
    clean: MANAGED_CLEAN,
    patched: MANAGED_PATCHED,
    parse: parseManaged,
  },
  {
    kind: 'permission-auto-allow',
    essential: true,
    anchor: PERMISSION_ANCHOR,
    clean: PERMISSION_CLEAN,
    patched: PERMISSION_PATCHED,
    parse: parsePermission,
  },
  {
    kind: 'tool-prompt',
    essential: true,
    anchor: PROMPT_ANCHOR,
    clean: PROMPT_CLEAN,
    patched: PROMPT_PATCHED,
    parse: parsePrompt,
  },
  {
    kind: 'git-explicit-target',
    essential: false,
    anchor: GIT_TARGET_ANCHOR,
    clean: GIT_TARGET_CLEAN,
    patched: GIT_TARGET_PATCHED,
    parse: parseGitExplicitTarget,
  },
  {
    kind: 'shell-exec-git-guard',
    essential: true,
    anchor: SHELL_EXEC_ANCHOR,
    clean: SHELL_EXEC_CLEAN,
    patched: SHELL_EXEC_PATCHED,
    parse: parseShellExecGuard,
  },
]

const built = createSiteFeature({
  name: 'worktree-admission',
  title: 'Registered worktree admission',
  description: 'Allow EnterWorktree to enter any Git-registered worktree in its existing repository scope, and let a worktree-isolated session run the git commands the built-in shell guard refuses because it cannot statically verify them.',
  requires: ['source-exec'],
  sites: SITES,
})

export const worktreeAdmissionFeature = built.feature
export const __testing = { ...built.__testing, sites: SITES }
