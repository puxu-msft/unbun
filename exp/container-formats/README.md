# 容器格式取证：ELF / PE32+ / Mach-O

| 属性 | 值 |
|---|---|
| 本文回答 | 三种容器格式的 Bun 载荷定位事实是怎么测出来的，如何重新取证 |
| 权威范围 | 本次实验的样本、方法与实测数值 |
| 不负责 | 当前实现的契约（见 [`docs/bun-sfx-format.md`](../../docs/bun-sfx-format.md)） |
| 实验日期 | 2026-08-15 |

## 起因

`unbun extract /mnt/c/Users/xp/.local/bin/claude.exe` 报 `readBinary: not an ELF file (bad magic)`。文件本身完全正常——是一个 PE32+，携带与 Linux 版同构的 Bun 载荷。缺口在容器层，不在模块图解码器。

## 探针

[`probe.mjs`](probe.mjs) 是本次调查所用探针的整理版。它**不依赖 `lib/`**，是一个独立的第二实现，因此可以用来复核 `lib/containers/` 的解析结果而不是自证。

```bash
bun exp/container-formats/probe.mjs <binary> [<binary> ...]
```

它报告容器格式、section/segment 全表、Bun trailer magic 的每一处出现位置，以及每处 magic 落在哪个 section 内、距该 section 末尾多远。最后一项是本次调查的关键读数。

## 样本

| 样本 | 来源 |
|---|---|
| `claude.exe` 2.1.233 | 真实安装，320,400,544 字节，PE32+ |
| `bun-linux-x64` / `bun-windows-x64` / `bun-darwin-arm64` / `bun-darwin-x64` | Bun 1.3.14 从 Linux 交叉编译的最小入口产物 |

交叉编译这条路是本次调查的方法论要点：Bun 能从任一主机为三种格式产出**真实**产物，因此 Mach-O 不必退化为手工合成件。复现命令：

```bash
printf 'console.log("hi")\n' > /tmp/entry.js
for t in bun-linux-x64 bun-windows-x64 bun-darwin-arm64 bun-darwin-x64; do
  bun build --compile --target=$t /tmp/entry.js --outfile /tmp/out-$t
done
```

## 实测结论

### 载荷定位

| 格式 | 载荷 section | 引擎内诱饵 magic 所在 |
|---|---|---|
| ELF64 | `.bun` | `.rodata` |
| PE32+ | `.bun` | `.rdata` |
| Mach-O 64 | `__BUN,__bun` | `__TEXT,__cstring` |

三种格式都出现两次 `---- Bun! ----`：一次是引擎只读数据区里的 HMR 常量副本，一次是载荷 section 尾部的真 trailer。既有的「在载荷窗口内取最后一次出现」策略在三格式下均已实测有效。

### PE 的 VirtualSize（本次最关键的一条）

探针的 `delta` 列即为此设计的直接证据——它是 section 末尾减去 trailer 末尾：

| 样本 | SizeOfRawData | VirtualSize | delta（按 VirtualSize） |
|---|---|---|---|
| `claude.exe` | 225,225,728 | 225,225,276 | 0 |
| 交叉编译 tiny | 512 | 182 | 0 |

`SizeOfRawData` 按 FileAlignment 向上填零对齐，真实 exe 上多出 452 字节；只有 `VirtualSize` 让 trailer 精确贴住 section 末尾，与 ELF 的既有不变量一致。

反向情形同样真实存在：`claude.exe` 的 `.data` 的 `VirtualSize` 是 2,270,072 而 `SizeOfRawData` 只有 129,024，文件里并没有那么多字节。故取值规则是 `min(VirtualSize || SizeOfRawData, SizeOfRawData)`。

### PE 的截断名碰撞

`claude.exe` 的第 8、9 个 section 名字**都是** `__DATA,_`——PE 名字段只有 8 字节，更长的名字被就地截断。按名索引的 map 会静默丢掉一条，因此实现另外保留完整有序的 `sectionList`。

### 随目标平台分化的两处

| 格式 | bunfs 前缀 | napi blob 头 |
|---|---|---|
| ELF | `/$bunfs/` | `\x7fELF` |
| PE | `B:/~BUN/` | `MZ` |
| Mach-O | `/$bunfs/` | `\xcf\xfa\xed\xfe`（推断） |

判定「随目标而非随主机」的依据：在 Linux 主机上交叉编译出的 Windows 产物同样是 `B:/~BUN/`，与 2026 年的真实 `claude.exe` 一致。

PE 的 napi 头由 `claude.exe` 内嵌的两个 `.node` blob 实测确认，提取出来 `file(1)` 报 `PE32+ executable (DLL)`。Mach-O 一栏是**推断**：当前无可用的 darwin `.node`，造不出带 napi blob 的 Mach-O SFX。缺口登记为 [`macho-napi-head-evidence`](../../docs/roadmap.md#macho-napi-head-evidence)。

## 未采纳的做法

**放宽成三格式并集**（接受任一前缀、任一原生头）。被否决的理由是它会让 PE 产物里出现 ELF 前缀时静默通过，白丢一次真实的格式漂移信号；`docs/bun-sfx-format.md` 的既定态度是显式拒绝而非模糊扫描。当前实现按容器格式严格取值，并有对应测试锁住这一严格性。

**为 Mach-O 造合成 fixture**。在发现 Bun 支持交叉编译后放弃——真实产物随手可得时，没有理由用合成件替代。

## 相关文档

- [Bun SFX 格式](../../docs/bun-sfx-format.md)
- [平台支持与 Production Write Gate](../../docs/platform-support.md)
- [路线图](../../docs/roadmap.md)
