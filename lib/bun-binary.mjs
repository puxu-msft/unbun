// lib/bun-binary.mjs — 二进制读取入口：raw reader + 容器格式解析的组合层。
//
// 格式解析本体在 lib/containers/（ELF / PE32+ / Mach-O）。本文件只做三件事：开 reader、调容器层、
// 定位默认 binary。保持导出面稳定，使 layout / extract / module-graph / cli 与既有测试无需改 import。
import { execSync } from 'node:child_process'
import { bufferReader, openFileReader } from './io/raw-reader.mjs'
import { readContainer, readElfContainer } from './containers/index.mjs'

export { bufferReader }
export { SUPPORTED_FORMATS } from './containers/index.mjs'

function withReader(path, parse) {
  const reader = openFileReader(path)
  try {
    parse(reader, path)
    return reader
  } catch (error) {
    reader.close()
    throw error
  }
}

// readBinary(path) —— 按 magic 自动分派 ELF / PE32+ / Mach-O。
// 未知格式报**实际 magic** 与支持列表，不再拿 ELF 的名义拒绝一切非 ELF 输入。
export function readBinary(path) {
  return withReader(path, readContainer)
}

// readElfBinary(path) —— 显式的 ELF-only 入口，非 ELF 输入报 "not an ELF file (bad magic)"。
// 保留是因为它是一个**不同的断言**：调用方要的就是 ELF，而不是「任何受支持容器」。
export function readElfBinary(path) {
  return withReader(path, readElfContainer)
}

export function defaultBinary() {
  const p = execSync('readlink -f "$(command -v claude)"', { encoding: 'utf8' }).trim()
  if (!p) throw new Error('could not locate claude binary; pass it explicitly')
  return p
}
