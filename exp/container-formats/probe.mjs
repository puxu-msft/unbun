// exp/container-formats/probe.mjs — 只读探针：对任意可执行文件报告容器结构与 Bun 载荷定位。
//
// 这是 2026-08-15 那次「为什么 unbun 读不了 claude.exe」调查所用探针的整理版。它**不依赖 lib/**，是独立的第二实现，因此可以用来复核 lib/containers/ 的解析结果，而不是自证。
//
// 用法：
//
//   bun exp/container-formats/probe.mjs <binary> [<binary> ...]
//
// 报告：容器格式、section/segment 表全量、Bun trailer magic 的全部出现位置，以及每处 magic 落在哪个 section 内。最后一项是关键——引擎只读数据区里有一份 HMR 常量副本，真 trailer 在载荷 section 尾部，二者必须能被区分开。
import { openSync, readSync, closeSync, fstatSync } from 'node:fs'

const MAGIC = Buffer.from('---- Bun! ----')
const CHUNK = 64 * 1024 * 1024

function reader(path) {
  const fd = openSync(path, 'r')
  const size = fstatSync(fd).size
  return {
    size,
    fd,
    slice(off, len) {
      const b = Buffer.allocUnsafe(len)
      let got = 0
      while (got < len) {
        const n = readSync(fd, b, got, len - got, off + got)
        if (n === 0) throw new Error(`short read at ${off}+${got} of ${len}`)
        got += n
      }
      return b
    },
    close() { closeSync(fd) },
  }
}

function detect(r) {
  const head = r.slice(0, 4)
  if (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) return 'elf'
  if (head[0] === 0x4d && head[1] === 0x5a) return 'pe'
  const le = head.readUInt32LE(0)
  const be = head.readUInt32BE(0)
  if (le === 0xfeedfacf || be === 0xfeedfacf) return 'macho'
  if (le === 0xfeedface || be === 0xfeedface) return 'macho32'
  if (be === 0xcafebabe || be === 0xcafebabf) return 'fat'
  return `unknown(${head.toString('hex')})`
}

function elfSections(r) {
  const h = r.slice(0, 64)
  const shoff = Number(h.readBigUInt64LE(0x28))
  const shent = h.readUInt16LE(0x3a)
  const shnum = h.readUInt16LE(0x3c)
  const shstrndx = h.readUInt16LE(0x3e)
  const t = r.slice(shoff, shnum * shent)
  const strOff = Number(t.readBigUInt64LE(shstrndx * shent + 0x18))
  const strSize = Number(t.readBigUInt64LE(shstrndx * shent + 0x20))
  const st = r.slice(strOff, strSize)
  const out = []
  for (let i = 0; i < shnum; i++) {
    const e = i * shent
    const ni = t.readUInt32LE(e)
    let end = ni
    while (end < st.length && st[end] !== 0) end++
    out.push({
      name: st.toString('latin1', ni, end),
      off: Number(t.readBigUInt64LE(e + 0x18)),
      size: Number(t.readBigUInt64LE(e + 0x20)),
      note: `type=${t.readUInt32LE(e + 4)}`,
    })
  }
  return out
}

function peSections(r) {
  const lfanew = r.slice(0x3c, 4).readUInt32LE(0)
  const coff = r.slice(lfanew + 4, 20)
  const nsec = coff.readUInt16LE(2)
  const optSize = coff.readUInt16LE(16)
  const t = r.slice(lfanew + 24 + optSize, nsec * 40)
  const out = []
  for (let i = 0; i < nsec; i++) {
    const e = i * 40
    const vsize = t.readUInt32LE(e + 8)
    const rawSize = t.readUInt32LE(e + 16)
    out.push({
      name: t.toString('latin1', e, e + 8).replace(/\0+$/, ''),
      off: t.readUInt32LE(e + 20),
      // 这里刻意报 VirtualSize 收窄后的长度：SizeOfRawData 含 FileAlignment 零填充，用它会让 trailer 不再贴着 section 末尾。
      size: vsize > 0 ? Math.min(vsize, rawSize) : rawSize,
      note: `vsize=${vsize} rawsize=${rawSize}`,
    })
  }
  return out
}

function machoSections(r) {
  const h = r.slice(0, 32)
  const ncmds = h.readUInt32LE(16)
  const soc = h.readUInt32LE(20)
  const c = r.slice(32, soc)
  const out = []
  let off = 0
  for (let i = 0; i < ncmds; i++) {
    const cmd = c.readUInt32LE(off)
    const size = c.readUInt32LE(off + 4)
    if (cmd === 0x19) {
      const seg = c.toString('latin1', off + 8, off + 24).replace(/\0+$/, '')
      const nsects = c.readUInt32LE(off + 64)
      for (let s = 0; s < nsects; s++) {
        const sr = off + 72 + s * 80
        const sect = c.toString('latin1', sr, sr + 16).replace(/\0+$/, '')
        const flags = c.readUInt32LE(sr + 64)
        out.push({
          name: `${seg},${sect}`,
          off: c.readUInt32LE(sr + 48),
          size: Number(c.readBigUInt64LE(sr + 40)),
          note: `flags=0x${flags.toString(16)}${(flags & 0xff) === 1 ? ' zerofill' : ''}`,
        })
      }
    }
    off += size
  }
  return out
}

function findMagic(r) {
  const hits = []
  let carry = Buffer.alloc(0)
  for (let off = 0; off < r.size; off += CHUNK) {
    const len = Math.min(CHUNK, r.size - off)
    const hay = Buffer.concat([carry, r.slice(off, len)])
    const base = off - carry.length
    let idx = 0
    while ((idx = hay.indexOf(MAGIC, idx)) !== -1) {
      hits.push(base + idx)
      idx++
    }
    carry = hay.subarray(hay.length - Math.min(hay.length, MAGIC.length - 1))
  }
  return hits
}

function probe(path) {
  const r = reader(path)
  try {
    const format = detect(r)
    console.log(`\n=== ${path}`)
    console.log(`format=${format} size=${r.size}`)
    if (format === 'fat' || format === 'macho32' || format.startsWith('unknown')) {
      console.log('（本探针只解 ELF64 / PE32+ / Mach-O 64 thin）')
      return
    }
    const sections = { elf: elfSections, pe: peSections, macho: machoSections }[format](r)
    console.log('sections:')
    for (const s of sections) {
      console.log(`  ${s.name.padEnd(18)} off=${String(s.off).padStart(10)} size=${String(s.size).padStart(10)}  ${s.note}`)
    }
    const hits = findMagic(r)
    console.log(`bun trailer magic ×${hits.length}:`)
    for (const at of hits) {
      const owner = sections.find((s) => at >= s.off && at < s.off + s.size)
      const end = owner ? owner.off + owner.size : null
      // trailer 是 "\n---- Bun! ----\n"（16 字节），magic 本身 14 字节且前面还有一个换行，故真 trailer 结束于 at+15。贴住 section 末尾的那一处才是真的。
      const tail = end === null ? '' : ` sectionEnd=${end} delta=${end - (at + 15)}`
      console.log(`  @${at} in ${owner ? owner.name : '(no section)'}${tail}`)
    }
  } finally {
    r.close()
  }
}

const targets = process.argv.slice(2)
if (targets.length === 0) {
  console.error('usage: bun exp/container-formats/probe.mjs <binary> [<binary> ...]')
  process.exitCode = 1
} else {
  for (const t of targets) probe(t)
}
