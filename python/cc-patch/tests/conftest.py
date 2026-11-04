import subprocess
from pathlib import Path

import pytest

from cc_patch import atomicio, orchestrate

MODULE_GRAPH = Path(__file__).resolve().parents[3] / "contract/vectors/feature-claude-v1/fixtures/source-exec-graph-clean.bin"


DECISION_JS = (
    'function x7$(H,$,q){'
    'if(!$?.experimental?.["claude/channel"])'
    'return{action:"skip",kind:"capability",reason:"server did not declare claude/channel capability"};'
    'if(n6()!=="firstParty")'
    'return{action:"skip",kind:"provider",reason:"channels are not available on third-party providers"};'
    'if(!oYH())'
    'return{action:"skip",kind:"disabled",reason:"channels feature is not currently available"};'
    'let _=TGH(H);'
    'if(!_)return{action:"skip",kind:"session",reason:`not in list`};'
    'else if(!_.dev)'
    'return{action:"skip",kind:"allowlist",reason:`server ${_.name} is not on the approved channels allowlist`};'
    'return{action:"register"}}'
)


@pytest.fixture(autouse=True)
def isolated_shared_store(monkeypatch, tmp_path):
    monkeypatch.setenv("UNBUN_CC_STORE", str(tmp_path / "shared-store"))
    monkeypatch.setattr(orchestrate, "STORE", None)
    monkeypatch.setattr(atomicio, "BACKUP_DIR", tmp_path / "legacy-backups")


def make_bundle() -> bytearray:
    text = (
        "// @bun @bytecode @bun-cjs\n"
        'function oYH(){return w$("tengu_harbor",!1)}'
        'function hV4(){return w$("tengu_harbor_permissions",!1)}'
        'X={URL:"https://code.claude.com/docs/en/overview",VERSION:"2.1.175"};'
        'if(i6["claude/channel"]&&(!oYH()||!b$q(u8.config.pluginSource)))delete i6["claude/channel"];'
        # 刻意用与真实二进制不同的 minified 变量名 `Q`（真实实测为 S/E/A 轮换），以在合成层面锁死「锚点不依赖变量名」这一回归防线。
        'agentTool={model:Q.enum(["sonnet","opus","haiku","fable"])'
        '.optional().describe(`Optional model override for this agent. any string ok`)};'
        'function RG(e){let r=(us()||{}).cleanupPeriodDays??etf;if(r===0)return null;}'
        'async function bDp(){await e.rm(i,{recursive:!0,force:!0}),w(`Cleaned up old image cache: ${i}`)}'
        'let{q:n,ts:i}=r.data;if(Date.now()-i>qef)return;return{q:n}}'
        'async function bYo(){return Vc("job_sweep_drafts",async()=>{'
        'await Promise.all(e.filter((r)=>r.startsWith(".draft-")).map(async(r)=>{}))})}'
        'function validateWt(v){if(v.length>64)throw Error(`too long`);for(let part of v.split("/")){'
        'if(part==="."||part==="..")throw Error(`dot`);if(part.toLowerCase().replace(/\\.+$/,"")===".git")throw Error(`git`);'
        'if(!Rx8.test(part))throw Error(`Invalid worktree name "${v}": each "/"-separated segment must be non-empty and contain only letters, digits, dots, underscores, and dashes`)}}function afterWt(){}'
        'async function enterRoot(x,{requireManagedLocation:flag}){let workItem=target(),repoRoot=repo();'
        'if(flag){let root=treeRoot(repoRoot),resolved;try{resolved=await fs.realpath(root)}catch{throw new Error(`Cannot enter worktree: ${root} does not exist, so ${x} cannot be a worktree managed by Claude Code.`)}if(canonZ(resolved)!==canonZ(root))throw new Error(`managed worktrees directory must not be a symlink`)}return registered(workItem)}'
        'async function enterTree(x,{requireManagedLocation:flag}){let workItem=target(),root=managed();'
        'if(flag){if(!canonZ(workItem).startsWith(canonZ(root+sep)))throw new Error(`Cannot enter worktree: ${x} is not under ${root}. Switching from this session is limited to worktrees managed by Claude Code (created under .claude/worktrees/ of this repository).`)}return registered(workItem)}'
        'async checkPermissions(perm){if(!perm.path)return{behavior:"allow",updatedInput:perm};'
        'return{behavior:"ask",decisionReason:{reason:`permission-root relocation \\u2014 a model-supplied worktree outside .claude/worktrees/`}}}'
        'In both cases the target must be a worktree under \\`.claude/worktrees/\\` of the same repository, and from a pinned agent the switch only affects this agent, not the parent session.'
        'for(let{flag:opt,dir:targetPath}of redirects)if(escapesWt(targetPath,guardedDir))return reject(`redirects git to the shared checkout via ${opt}`)'
        'let v=r==="bash"?probeGit(cmd=await parseIt(req),wd,guardedDir):null;'
        'if(v)return note(`[worktree] blocked shell exec: command redirects git into the shared checkout: cwd=${wd} isolationRoot=${guardedDir}`,{level:"warn"})'
        + DECISION_JS
    )
    # source-exec semantics v2 的站点在 Bun 模块图记录里。追加独立生成器产出的 linked-payload 模块图，放在最末，使它的 trailer 是全文最后一个；与 contract/golden/claude-v2 的做法一致，共享 transaction vector 的 edit 计数因此对两侧语料都成立。
    return bytearray(text.encode("latin-1") + MODULE_GRAPH.read_bytes())


@pytest.fixture(name="make_bundle")
def make_bundle_fixture():
    return make_bundle


@pytest.fixture
def fake_codesign():
    calls: list[list[str]] = []
    responder = {"fn": lambda args: subprocess.CompletedProcess(args, 0, "", "")}

    def runner(args):
        calls.append(list(args))
        return responder["fn"](args)

    return type(
        "FakeCodesign",
        (),
        {
            "calls": calls,
            "runner": staticmethod(runner),
            "set": lambda self, fn: responder.__setitem__("fn", fn),
        },
    )()
