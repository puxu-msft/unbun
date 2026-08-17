#!/usr/bin/env bash
# 干净 checkout 验收闸门。
#
# 为什么要有这个脚本，而不是靠「记得这么跑」：本机 `bun test` 绿只说明「工作树 + 本机残留」可用。
# 这条判据本身早已写在项目记忆里，而它在 2026-08-05 一天之内被**执行错了两次**：
#
#   ① 只解出副本跑了 `test/patch test/contract` 子集且**没装依赖**，得到 318 pass 的假绿。
#      子集选择本身掩盖了缺失的 node_modules——不需要 ajv/ink/react 的子集照样全绿。
#   ② 用 `tail -5` 收集结果，全量跑出的那一次失败**把用例名冲掉了**，于是拿到一个「有偶发失败但不知道是哪条」的结果，无从修。
#
# 两次的共同点是：跑错闸门产生的绿与真绿**外观完全一样**，没有任何东西会浮出来。这正是该做成机制而不是纪律的那一类。
#
# 用法：
#   scripts/clean-checkout-gate.sh              # 跑一轮双侧全量
#   scripts/clean-checkout-gate.sh --runs 5     # JS 侧重复 5 轮，用于暴露 flake
#   scripts/clean-checkout-gate.sh --keep-dir /path/to/dir
#
# 退出码：0 = 全绿；1 = 有失败；2 = 拒绝执行（前置条件不满足）。
set -uo pipefail

REPO_ROOT=$(git rev-parse --show-toplevel)
cd "$REPO_ROOT"

RUNS=1
KEEP_DIR=""
while [ $# -gt 0 ]; do
  case "$1" in
    --runs) RUNS="$2"; shift 2 ;;
    --keep-dir) KEEP_DIR="$2"; shift 2 ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

# ── 前置闸门：绝不在验收跑里执行真机 claude ────────────────────────────────────────────
#
# `test/interop/runtime-oracle.test.mjs` 是全仓唯一会执行真实 Claude 二进制的测试，它自身是 fail-closed 的（必须显式 `UNBUN_CC_ALLOW_BINARY_EXECUTION=1`）。这里**再拒一道**：验收跑的目的是证明代码可用，不是演练真机执行；而真机执行会改用户的 ~/.claude。
#
# 选择「拒绝」而不是「静默 unset」：静默覆盖调用者的意图，会让人以为自己跑的是授权版本。
#
# 谓词必须对准 hazard 本身。`runtime-oracle.test.mjs` 只在值**恰为 `1`** 时才执行二进制，所以只有 `=1` 才拒；`=0` 之类的值不会执行任何东西，拒它是误报——而误报会让闸门被绕过，最终等于没建。其余非空值只提示，不拦。
if [ "${UNBUN_CC_ALLOW_BINARY_EXECUTION:-}" = "1" ]; then
  echo "拒绝执行：检测到 UNBUN_CC_ALLOW_BINARY_EXECUTION=1" >&2
  echo "验收闸门不得执行真机 claude 二进制（它会改 ~/.claude）。请在未设该变量的环境下重跑。" >&2
  exit 2
fi
if [ -n "${UNBUN_CC_ALLOW_BINARY_EXECUTION:-}" ]; then
  echo "提示：UNBUN_CC_ALLOW_BINARY_EXECUTION=${UNBUN_CC_ALLOW_BINARY_EXECUTION}（非 1，不会执行二进制），继续。"
fi
#
# 刻意**不设** UNBUN_CC_CLEAN_FIXTURE=/nonexistent。它是旧的纪律式做法，现已被上面那道机制取代；更要紧的是设了它会让 `liveFixturePresent` 为假，从而**抑制掉那句刻意设计的大声跳过警告**——而那句警告的存在理由正是「静默跳过会让『从未跑过』看起来像『跑过且通过』」。

HEAD_SHA=$(git rev-parse --short HEAD)
DIRTY=$(git status --porcelain)

echo "════ 干净 checkout 验收闸门 ════"
echo "HEAD          : $HEAD_SHA"

# 未提交的改动**不会**被测到。这一条踩过：一次 91 行的修复只在工作树里，本机全绿而干净副本失败。
if [ -n "$DIRTY" ]; then
  echo "⚠ 工作树有未提交改动，以下内容不在本次验收范围内："
  echo "$DIRTY" | sed 's/^/    /'
fi

WORK_DIR=${KEEP_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/unbun-clean-XXXXXX")}
# 日志必须落在被检检出**之外**。放在里面时，闸门会污染它正在检验的那棵树：prose-wrap 的 scope 在无 .git 的副本里改为遍历文件系统，于是 `.gate-logs/*` 被当成新增的 immutable 数据，闸门把自己写的日志判成被检对象的缺陷。
LOG_DIR="${WORK_DIR%/}.gate-logs"
mkdir -p "$LOG_DIR"
echo "副本目录      : $WORK_DIR"
echo

git archive HEAD | tar -x -C "$WORK_DIR" || { echo "git archive 失败" >&2; exit 2; }

# 副本里没有 .git，而 prose-wrap 的 scope 需要知道「哪些文件是被跟踪的」。名册在这里从**被抽取的那个 revision** 现算并导出到检出之外，用完即弃：它是导出物不是维护物，因此不存在需要同步的第二真相。
#
# 缺了它会怎样（实测 2026-08-17，`--runs 2`）：第一轮的 interop 用例经 `uv run` 在副本内生成 96 个 `__pycache__/*.pyc` 与 `.pytest_cache/*`，第二轮把它们当成新增的受保护数据，immutable 基线比对变红——闸门因为自己跑出来的产物而判被检对象有缺陷。检查器现在在两者都拿不到时大声失败，所以这一行若被删掉，副本里的第一次 `bun test` 就会响亮报错，而不是安静地换一个文件集合。
git ls-tree -r --name-only HEAD > "$LOG_DIR/tracked-files.txt" || { echo "git ls-tree 失败" >&2; exit 2; }
export UNBUN_PROSE_TRACKED_FILES="$LOG_DIR/tracked-files.txt"

echo "── 装依赖（子集跑不需要依赖的测试会掩盖这一步的缺失）──"
( cd "$WORK_DIR" && bun install --frozen-lockfile ) > "$LOG_DIR/install.log" 2>&1
if [ $? -ne 0 ]; then
  echo "bun install 失败，见 $LOG_DIR/install.log" >&2
  tail -20 "$LOG_DIR/install.log" >&2
  exit 2
fi
tail -1 "$LOG_DIR/install.log"
echo

echo "── 长期文档闸门 ──"
( cd "$WORK_DIR" && bun run check:docs ) > "$LOG_DIR/docs.log" 2>&1
DOCS_RC=$?
if [ $DOCS_RC -ne 0 ]; then
  echo "文档闸门失败，见 $LOG_DIR/docs.log" >&2
  sed -n '1,120p' "$LOG_DIR/docs.log" >&2
  exit 1
fi
tail -3 "$LOG_DIR/docs.log"
echo

FAILED=0

# 全量输出落盘再提取，绝不用 tail 直接看——失败用例名就是那样丢的。
#
# 提取谓词必须对准 bun 的**真实**输出形态：失败行以 `✗` 开头并夹带 ANSI 序列，**不是** `(fail)`。
# 第一版写的就是 `(fail)`，结果闸门连抓两次失败却一个名字都没打出来——一个「记不下失败名的闸门」与没有闸门等价，而它看起来是在工作的。这里用 `strings` 剥掉控制字符再匹配。
extract_js_failures() {
  sed 's/\x1b\[[0-9;]*m//g' "$1" | grep -E '^✗' | sed 's/^/      /'
}

summarize_js() {
  local log="$1" label="$2"
  local line failures
  line=$(grep -oE "[0-9]+ (pass|fail|skip)" "$log" | tr '\n' ' ')
  echo "  $label: ${line:-<无法解析，见 $log>}"
  failures=$(extract_js_failures "$log")
  if [ -n "$failures" ]; then
    echo "    失败用例："
    echo "$failures"
    return 1
  fi
  # 防空跑：`✗` 一条都没提取到，但汇总行里 fail 计数非零 ⇒ 提取谓词又漂了，必须当失败处理，而不是当成「没找到失败所以通过」。
  if grep -qE "^\s*[1-9][0-9]* fail" <(sed 's/\x1b\[[0-9;]*m//g' "$log"); then
    echo "    ⚠ 汇总行报告有失败，但未能提取到用例名——提取谓词可能已与 bun 输出格式脱节，请看 $log"
    return 1
  fi
  return 0
}

echo "── JS 全量（$RUNS 轮）──"
for i in $(seq 1 "$RUNS"); do
  ( cd "$WORK_DIR" && bun test ) > "$LOG_DIR/js-run$i.log" 2>&1
  js_rc=$?
  # 判定来自**退出码**，不来自「能否提取到失败名」。
  #
  # 第一版把两者接在了一起：`summarize_js || FAILED=1`，而 summarize_js 的返回值取决于能否 grep 到失败行。谓词写错（找 `(fail)`，而 bun 打的是 `✗`）之后，闸门连抓两次真实失败却报「✅ 全绿」——**它犯的正是它被建来防的那个错**：判定与观测同源，观测坏了判定跟着坏，且外观与真绿完全一样。
  #
  # 名字提取现在只负责**可诊断性**，不负责判定；两者都失灵时由 summarize_js 里的补集检查兜底。
  summarize_js "$LOG_DIR/js-run$i.log" "run$i"
  name_rc=$?
  if [ $js_rc -ne 0 ]; then
    FAILED=1
    [ $name_rc -eq 0 ] && echo "    ⚠ 退出码 $js_rc 表示失败，但未提取到任何用例名——见 $LOG_DIR/js-run$i.log"
  elif [ $name_rc -ne 0 ]; then
    # 反向不一致同样要说：退出码 0 却提取到了失败行，说明有东西在吞退出码。
    FAILED=1
    echo "    ⚠ 退出码为 0，但日志里存在失败用例行——疑似退出码被吞，见 $LOG_DIR/js-run$i.log"
  fi
done
echo

echo "── Python 全量 ──"
( cd "$WORK_DIR" && uv run --directory python/cc-patch pytest -q ) > "$LOG_DIR/python.log" 2>&1
PY_RC=$?
grep -E "passed|failed|error" "$LOG_DIR/python.log" | tail -2 | sed 's/^/  /'
if [ $PY_RC -ne 0 ]; then
  echo "  失败用例："
  grep -E "^FAILED|^ERROR" "$LOG_DIR/python.log" | sed 's/^/    /'
  FAILED=1
fi
echo

echo "── golden 校验和 ──"
( cd "$WORK_DIR" && sha256sum --check contract/golden/SHA256SUMS ) 2>&1 | sed 's/^/  /'
( cd "$WORK_DIR" && sha256sum --check --status contract/golden/SHA256SUMS ) || FAILED=1
echo

echo "════ 结果 ════"
echo "日志目录: $LOG_DIR"
if [ $FAILED -eq 0 ]; then
  echo "✅ 全绿（HEAD=$HEAD_SHA，$RUNS 轮 JS + 1 轮 Python）"
  [ -n "$DIRTY" ] && echo "⚠ 但工作树仍有未提交改动，它们未被验收。"
  exit 0
fi
echo "❌ 有失败，见上方用例名与 $LOG_DIR"
exit 1
