#!/usr/bin/env bun
// 生成 claude-v2 golden 对。
//
// 为什么新增一对而不是改历史那对：`claude-v1/synthetic-2.1.175-*.bin` 是从退役实现逐字节核对
// 迁入的**历史证据**，往里加新 feature 的锚点会毁掉它的 provenance。新 feature 在那份 blob 上
// 报 `unsupported` 是**正确观测**，不是缺陷。
//
// 本对的构造刻意是历史 clean 字节的**严格超集**：原样前缀 + 追加四段新站点的 minified 片段。
// 于是 `cmp` 出来的差异恰好是新增的锚点，人工复核成本极低。
//
// 用法：`bun contract/golden/claude-v2/_generate.mjs [--check]`
//   不带参数 = 写盘；`--check` = 只校验现有文件与生成结果一致（供 CI / 收口用）。
import { readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'

import { claudeFeatureRegistry } from '../../../lib/patch/targets/claude/index.mjs'

const HERE = new URL('./', import.meta.url)
const HISTORICAL_CLEAN = new URL('../claude-v1/synthetic-2.1.175-clean.bin', import.meta.url)

// 逐字复刻真机 2.1.220 的 minified 形态。片段之间留填充，使锚点不落在彼此的文法窗里互相干扰。
const FILLER = 'x'.repeat(96)
const SNIPPETS = [
  // session-gc:cutoff
  'function RG(e){let r=(us()||{}).cleanupPeriodDays??etf;if(r===0)return null;if(e!==void 0&&e<r)r=e;let n=r*24*60*60*1000;return new Date(Date.now()-n)}',
  // session-gc:image-cache
  'for(let o of n){if(o.name===r)continue;let i=V_n.join(t,o.name);try{await e.rm(i,{recursive:!0,force:!0}),w(`Cleaned up old image cache: ${i}`)}catch{}}',
  // draft-retention:read-ttl 与 draft-retention:sweep 共用锚点，必须保持相邻且顺序不变
  'let{q:n,collapsed:o,ts:i}=r.data;if(Date.now()-i>qef)return;return{q:n,collapsed:o??[]}}'
  + 'async function bYo(){return Vc("job_sweep_drafts",async()=>{let e;try{e=await Ibt.readdir(BN())}catch{return}'
  + 'let t=Date.now();await Promise.all(e.filter((r)=>r.startsWith(".draft-")).map(async(r)=>{}))})}',
]

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function build() {
  const historical = await readFile(HISTORICAL_CLEAN)
  const appended = Buffer.from(SNIPPETS.map((snippet) => FILLER + snippet).join('') + FILLER, 'latin1')
  const clean = Buffer.concat([historical, appended])

  // all-patched 由**生产实现**依拓扑序 apply 出来，而不是手写 patched 字节。手写会让 golden 与
  // 实现同源出错、一起绿；由实现生成再由**另一套实现**验证，才是有意义的 oracle。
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
