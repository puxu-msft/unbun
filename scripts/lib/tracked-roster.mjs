import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'

// 「被跟踪的文件」这个集合有唯一一份解析顺序，两道闸门（`check-docs.mjs`、`prose-wrap.mjs`）共用它。
//
// 它不是遍历文件系统得来的：遍历会照单全收 `.gitignore` 掉的构建产物与抽取产物，而闸门一旦把这些算进被检对象，就会因为自己或别人生成的东西去判被检对象有缺陷。实测过两次同形态的事故——闸门把自己写的日志当成新增受保护数据，以及第一轮跑出的 `__pycache__` 让第二轮变红。
//
// 名册由抽取方在抽取那一刻从被检 revision 现算并导出（`clean-checkout-gate.sh` 用 `git ls-tree -r --name-only HEAD` 写进检出之外的日志目录，再经 `UNBUN_PROSE_TRACKED_FILES` 传入），用完即弃、不入库、无从漂移。本仓工作树里退回 `git ls-files`。
//
// 两者都拿不到时**大声失败**，绝不退回遍历：一个安静给出错误文件集合的检查器，比没有检查器更糟。
//
// 注意与 `repository-roster.mjs` 的同名 `trackedFiles` 不是一回事：那一份读的是 JSON `{files:[…]}` 名册并做漂移断言，这一份读的是换行分隔的纯文本导出物。
export function exportedRoster({root, rosterPath = process.env.UNBUN_PROSE_TRACKED_FILES} = {}) {
  if (rosterPath) return splitRoster(readFileSync(rosterPath, 'utf8'))
  try {
    return splitRoster(execFileSync('git', ['ls-files'], {cwd: root, encoding: 'utf8'}))
  } catch (cause) {
    throw new Error(
      'cannot enumerate tracked files: no usable git index here. Set UNBUN_PROSE_TRACKED_FILES to a newline-separated roster exported from the revision under test.',
      {cause},
    )
  }
}

function splitRoster(text) {
  return text.split('\n').map((line) => line.trim()).filter(Boolean)
}
