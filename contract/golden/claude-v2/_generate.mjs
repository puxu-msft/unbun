#!/usr/bin/env bun
// 生成 claude-v2 golden 对。
//
// 为什么新增一对而不是改历史那对：`claude-v1/synthetic-2.1.175-*.bin` 是从退役实现逐字节核对迁入的**历史证据**，往里加新 feature 的锚点会毁掉它的 provenance。新 feature 在那份 blob 上报 `unsupported` 是**正确观测**，不是缺陷。
//
// 本对的构造刻意是历史 clean 字节的**严格超集**：原样前缀 + 追加所有 post-v1 feature 站点的独立 minified 片段。
// 于是 `cmp` 出来的差异恰好是新增的锚点，人工复核成本极低。
//
// 用法：`bun contract/golden/claude-v2/_generate.mjs [--check]`
//   不带参数 = 写盘；`--check` = 只校验现有文件与生成结果一致（供 CI / 收口用）。
import { readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'

import { claudeFeatureRegistry } from '../../../lib/patch/targets/claude/index.mjs'

const HERE = new URL('./', import.meta.url)
const HISTORICAL_CLEAN = new URL('../claude-v1/synthetic-2.1.175-clean.bin', import.meta.url)
// source-exec semantics v2 的站点在 Bun 模块图记录里，不在 JS 文本里。追加一份独立生成器产出的 linked-payload 模块图（见 `contract/vectors/feature-claude-v1/_generate_source_exec_graph.py`），放在文件最末，使它的 trailer 是全文件最后一个 trailer。
const MODULE_GRAPH = new URL('../../vectors/feature-claude-v1/fixtures/source-exec-graph-clean.bin', import.meta.url)

// 逐字复刻真机 2.1.220 的 minified 形态。片段之间留填充，使锚点不落在彼此的文法窗里互相干扰。
const FILLER = 'x'.repeat(96)

// image-cache 站点的日志函数名。**刻意取一个不同于所有已审计拼写的名字**：真机 2.1.214 是 `T(`，2.1.217/2.1.220 是 `w(`，JS 本地合成语料用 `qq7(`。这个 feature 曾经真的把 `w` 焊进文法，于是 2.1.214 被误报 `unsupported`，而两侧单元测试全绿——夹具都从同一版本复制而来。
//
// 取独立名字之后，golden 与其他语料构成双向 oracle：实现若焊死真机／本地拼写，golden 变红；若反过来焊死 golden 这个名字，其他合成语料变红。任何单一名字都能被写死，两个不同来源的名字不能同时被同一个常量满足。
//
// 这份枚举只声明**截至当前已审计**的拼写，不冒充未来所有 Claude build 的完备集合。将来审计新 build 发现第三种真机拼写时，先把它追加到这个具名集合，再判断 golden 是否仍独立。具名常量让文档与生成期闸门引用同一个概念，避免散落的手写两元素数组被误读成「任一未来拼写」。
const AUDITED_NON_GOLDEN_LOGGER_SPELLINGS = Object.freeze(['T', 'w', 'qq7'])

// 多字符且含数字，顺带证明文法没有假设 logger 是单字符。
const IMAGE_CACHE_LOGGER = '$z9'
const SNIPPETS = [
  // session-gc:cutoff
  'function RG(e){let r=(us()||{}).cleanupPeriodDays??etf;if(r===0)return null;if(e!==void 0&&e<r)r=e;let n=r*24*60*60*1000;return new Date(Date.now()-n)}',
  // session-gc:image-cache
  'for(let o of n){if(o.name===r)continue;let i=V_n.join(t,o.name);try{await e.rm(i,{recursive:!0,force:!0}),'
  + IMAGE_CACHE_LOGGER + '(`Cleaned up old image cache: ${i}`)}catch{}}',
  // draft-retention:read-ttl 与 draft-retention:sweep 共用锚点，必须保持相邻且顺序不变
  'let{q:n,collapsed:o,ts:i}=r.data;if(Date.now()-i>qef)return;return{q:n,collapsed:o??[]}}'
  + 'async function bYo(){return Vc("job_sweep_drafts",async()=>{let e;try{e=await Ibt.readdir(BN())}catch{return}'
  + 'let t=Date.now();await Promise.all(e.filter((r)=>r.startsWith(".draft-")).map(async(r)=>{}))})}',
  // worktree-admission：故意使用与真机／Python fixture 不同的 identifiers。
  'function checkWt(q){if(q.length>64)throw Error(`too long`);for(let component of q.split("/")){'
  + 'if(component==="."||component==="..")throw Error(`dot`);if(component.toLowerCase().replace(/\\.+$/,"")===".git")throw Error(`git`);'
  + 'if(!$Wt7.test(component))throw Error(`Invalid worktree name "${q}": each "/"-separated segment must be non-empty and contain only letters, digits, dots, underscores, and dashes`)}}function afterWt(){}',
  'async function switchRoot(z,{requireManagedLocation:gate}){let destination=target(),repoRoot=repo();'
  + 'if(gate){let managedRoot=rootHelper(repoRoot),resolved;try{resolved=await fs.realpath(managedRoot)}catch{throw new Error(`Cannot enter worktree: ${managedRoot} does not exist, so ${z} cannot be a worktree managed by Claude Code.`)}if(canon(resolved)!==canon(managedRoot))throw new Error(`managed worktrees directory must not be a symlink`)}return registered(destination)}',
  'async function switchTree(z,{requireManagedLocation:gate}){let destination=target(),managedRoot=managed();'
  + 'if(gate){if(!normalizeX(destination).startsWith(normalizeX(managedRoot+sep)))throw new Error(`Cannot enter worktree: ${z} is not under ${managedRoot}. Switching from this session is limited to worktrees managed by Claude Code (created under .claude/worktrees/ of this repository).`)}return registered(destination)}',
  'async checkPermissions(request){if(!request.path)return{behavior:"allow",updatedInput:request};'
  + 'return{behavior:"ask",decisionReason:{reason:`permission-root relocation \\u2014 a model-supplied worktree outside .claude/worktrees/`}}}',
  'In both cases the target must be a worktree under \\`.claude/worktrees/\\` of the same repository, and from a pinned agent the switch only affects this agent, not the parent session.',
  // worktree-admission Git explicit target guard：继续使用独立 identifiers，且该站点在 2.1.214 缺失。
  'for(let{flag:option,dir:destination}of targets)if(pathEscapes(destination,guardedRoot))return reject(`redirects git to the shared checkout via ${option}`)',
  // worktree-admission shell-exec guard：verdict 标识符长度取 4，用以覆盖 `!!!1` 这一奇偶分支。
  'let verd=r==="bash"?inspectGit(parsed=await parseCmd(request),workdir,guardedRoot):null;'
  + 'if(verd)return note(`[worktree] blocked shell exec: command redirects git into the shared checkout: cwd=${workdir} isolationRoot=${guardedRoot}`,{level:"warn"})',
]

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function build() {
  const historical = await readFile(HISTORICAL_CLEAN)
  const appended = Buffer.from(SNIPPETS.map((snippet) => FILLER + snippet).join('') + FILLER, 'latin1')
  const clean = Buffer.concat([historical, appended, await readFile(MODULE_GRAPH)])

  // all-patched 由**生产实现**依拓扑序 apply 出来，而不是手写 patched 字节。手写会让 golden 与实现同源出错、一起绿；由实现生成再由**另一套实现**验证，才是有意义的 oracle。
  let patched = Buffer.from(clean)
  for (const name of claudeFeatureRegistry.topologicalNames()) {
    patched = claudeFeatureRegistry.get(name).apply(patched).bytes
  }

  // 生成期自证，任何一条不成立就不写盘。
  const states = (bytes) => Object.fromEntries(
    claudeFeatureRegistry.features().map((feature) => [feature.name, feature.detect(bytes).state]),
  )
  const cleanStates = states(clean)
  const patchedStates = states(patched)
  for (const [name, state] of Object.entries(cleanStates)) {
    if (state !== 'clean') throw new Error(`generated clean golden is ${state} for ${name}`)
  }
  for (const [name, state] of Object.entries(patchedStates)) {
    if (state !== 'patched') throw new Error(`generated patched golden is ${state} for ${name}`)
  }
  if (patched.length !== clean.length) throw new Error('patched golden changed length')
  if (!clean.subarray(0, historical.length).equals(historical)) throw new Error('clean golden is not a superset of the historical bytes')

  // logger 名的多样性是这份 golden 的**鉴别力来源**，不是无关细节：一旦有人把它改回已审计语料用过的拼写，golden 就再也区分不出「文法通用」与「文法焊死了那个名字」，而这个退化 **完全静默**——两侧套件照样全绿。所以在生成期把它挡住。
  for (const spelling of AUDITED_NON_GOLDEN_LOGGER_SPELLINGS) {
    if (IMAGE_CACHE_LOGGER === spelling) {
      throw new Error(`image-cache logger must differ from every audited non-golden spelling (got ${spelling})`)
    }
  }

  return { clean, patched, historicalLength: historical.length }
}

const check = process.argv.includes('--check')
const { clean, patched, historicalLength } = await build()
const targets = [
  [new URL('synthetic-clean.bin', HERE), clean],
  [new URL('synthetic-all-patched.bin', HERE), patched],
]

let failed = false
for (const [url, bytes] of targets) {
  if (check) {
    const existing = await readFile(url).catch(() => null)
    const ok = existing?.equals(bytes) === true
    if (!ok) failed = true
    console.log(`${ok ? 'ok  ' : 'DIFF'} ${url.pathname.split('/').pop()} ${sha256(bytes)}`)
  } else {
    await writeFile(url, bytes)
    console.log(`wrote ${url.pathname.split('/').pop()} ${bytes.length} bytes sha256=${sha256(bytes)}`)
  }
}
console.log(`historical prefix: ${historicalLength} bytes; appended: ${clean.length - historicalLength} bytes`)
if (failed) process.exit(1)
