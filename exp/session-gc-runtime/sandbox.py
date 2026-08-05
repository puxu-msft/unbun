#!/usr/bin/env python3
"""OS 级隔离屏障：让被测的 claude 副本**没有权限**改动真实 `~/.claude`。

用户对本 harness 的逐字要求是「隔离的更加彻底，使其无法有权限修改 `~/.claude`」。仅靠
`HOME` / `CLAUDE_CONFIG_DIR` 环境变量重定向**不满足**这个要求——环境变量是被测进程可以忽略
的约定，不是权限。任何读 `os.homedir()` 之外路径的代码、任何硬编码路径、harness 自身的 bug，
都能穿透它。

因此这里用 `bwrap`（bubblewrap）的 mount namespace 做强制边界：

  * `--ro-bind / /`      整个文件系统只读
  * `--tmpfs <IPC 目录>`  盖住宿主 IPC 面，见下
  * `--tmpfs /home/xp`   真实 home 被空 tmpfs 盖住，`~/.claude` 在沙箱内**根本不存在**
  * `--bind TMPROOT`     唯一可写位置
  * `--unshare-all`      user / pid / net / ipc / uts / cgroup 全部独立
  * `--cap-drop ALL`     丢弃全部 capability
  * `--clearenv`         只注入白名单环境变量

`--unshare-net` 意味着宿主 loopback 不可达，所以 mock server **必须跑在同一个沙箱内**。

## 只读挂载**挡不住 unix socket**——这是第一版漏掉的一整个面

`--ro-bind / /` 会把 `/run`、`/tmp`、`/mnt` 下的宿主 socket 一并带进沙箱，而 `--unshare-net`
只隔离**网络** namespace，对 unix domain socket 无效。实测（2026-08-04，由独立复核查出并经本人
复现）：第一版配置下沙箱内可见 **76 个宿主 socket**，且 `docker version` 成功返回宿主 daemon 的
`29.6.2`——当前用户在 `docker` 组，而拿到 daemon socket 就等于拿到「让 daemon 在沙箱之外挂载
任意宿主路径」的能力。mount namespace、`--cap-drop ALL`、空 home tmpfs 一个都拦不住。

即：**第一版那句「被测进程无权限修改 `~/.claude`」不成立**。四条正控（路径写被拒、PID 隔离、
FD 不继承、指纹稳定）恰好都不覆盖这个面——它们证明的是「直接路径写走不通」，而 socket 走的
根本不是路径写。

本机上需要盖住的面（`find / -type s` 实测）：

  /run     宿主 systemd / journal / D-Bus / docker.sock / WSL interop
  /tmp     tmux、ssh-agent
  /mnt     WSL 特有：/mnt/wslg 的 VS Code IPC 与 Wayland，
           /mnt/wsl/docker-desktop/shared-sockets 的 filesystem.sock、docker.proxy.sock 等
  /dev/shm POSIX 共享内存

盖完实测 socket 数为 **0**，docker 不可达，而 TMPROOT 可写、`python3` 可用。

**注意这份清单是本机实测的，不是通用清单。** 换一台机器可能有别的 IPC 面，所以
`verify_no_host_ipc()` 不检查「这几个目录盖住了没」，而是直接**枚举整个沙箱里还剩几个 socket
并要求为 0**——判据是可枚举的补集，不是我列得全不全。

## 屏障正控只打合成 host-home，绝不碰真实 `~/.claude`

一个自然但**错误**的正控是：把真实 `/home/xp` 只读挂进沙箱，然后 `touch ~/.claude/probe`，
要求 EROFS。它错在——它要验证的失败场景恰恰是屏障没生效，**而在那个场景里它会真的写进用户
目录**。这不是「证明不能写」，是拿一次被明令禁止的真实写去赌配置正确。

替换成两个纯 `/tmp` 变体（见 `verify_barrier`）：合成一个 host-home，往它里面放 canary，
分别验证「只读挂载时写被拒且 canary 不变」与「tmpfs 覆盖时 canary 不可见」。

真实 `/home/xp/.claude` 在整个 harness 中**只允许作为只读 metadata 对账的对象**。
"""

from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path

REAL_HOME = Path(os.path.expanduser("~"))
REAL_CLAUDE_DIR = REAL_HOME / ".claude"

# 需要用空 tmpfs 盖住的宿主 IPC 面。见模块 docstring：只读挂载挡不住 unix socket。
# 这份清单是本机实测得来的，判据不靠它完整——完整性由 verify_no_host_ipc() 的枚举式补集断言保证。
IPC_MASKS = (
    "/run",
    "/tmp",
    "/mnt",
    "/dev/shm",
)

# 只注入这些环境变量；其余一律被 --clearenv 清掉。
ENV_ALLOWLIST = (
    "PATH",
    "LANG",
    "TERM",
)


class SandboxUnavailable(RuntimeError):
    """`bwrap` 不存在或不可用。调用方必须**跳过并大声告警**，不得降级成环境变量隔离。"""


def bwrap_path() -> str:
    found = shutil.which("bwrap")
    if not found:
        raise SandboxUnavailable("bwrap is not on PATH")
    return found


def build_argv(
    *,
    tmproot: Path,
    home_mode: str = "tmpfs",
    host_home_source: Path | None = None,
    env: dict[str, str] | None = None,
) -> list[str]:
    """构造 bwrap argv。

    `home_mode`:
      * ``"tmpfs"``   —— 用空 tmpfs 盖住 ``REAL_HOME``（生产模式）。
      * ``"ro-bind"`` —— 把 ``host_home_source``（**必须**在 /tmp 下）只读挂到 ``REAL_HOME``
        的位置，仅供屏障正控使用。
    """
    if home_mode not in ("tmpfs", "ro-bind"):
        raise ValueError(f"unknown home_mode: {home_mode}")
    tmproot = tmproot.resolve()
    if not str(tmproot).startswith("/tmp/"):
        # 可写位置必须在 /tmp 下：这是 harness 自身的 fail-closed，防止有人把仓库或 home
        # 传进来当可写根。
        raise ValueError(f"writable root must live under /tmp, got {tmproot}")

    argv = [
        bwrap_path(),
        "--unshare-all",
        "--unshare-pid",
        "--unshare-net",
        "--cap-drop", "ALL",
        "--new-session",
        "--clearenv",
        "--ro-bind", "/", "/",
    ]

    if home_mode == "tmpfs":
        argv += ["--tmpfs", str(REAL_HOME)]
    else:
        if host_home_source is None:
            raise ValueError("ro-bind mode needs host_home_source")
        source = host_home_source.resolve()
        if not str(source).startswith("/tmp/"):
            raise ValueError(f"synthetic host home must live under /tmp, got {source}")
        argv += ["--ro-bind", str(source), str(REAL_HOME)]

    # IPC 面必须在 bind TMPROOT **之前**盖：TMPROOT 在 /tmp 下，顺序反了会把它一并盖掉。
    for masked in IPC_MASKS:
        argv += ["--tmpfs", masked]

    argv += [
        "--bind", str(tmproot), str(tmproot),
        "--proc", "/proc",
        "--dev", "/dev",
        "--die-with-parent",
    ]
    for key, value in (env or {}).items():
        argv += ["--setenv", key, value]
    return argv


def inherited_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    env = {key: os.environ[key] for key in ENV_ALLOWLIST if key in os.environ}
    env.update(extra or {})
    return env


def run(
    command: list[str],
    *,
    tmproot: Path,
    home_mode: str = "tmpfs",
    host_home_source: Path | None = None,
    env: dict[str, str] | None = None,
    timeout: float = 120.0,
) -> subprocess.CompletedProcess:
    argv = build_argv(
        tmproot=tmproot,
        home_mode=home_mode,
        host_home_source=host_home_source,
        env=inherited_env(env),
    )
    return subprocess.run(
        argv + command,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
        # 显式而非依赖默认值：mount namespace **管不住启动时继承的可写 fd**。整个文件系统只读、
        # 真实 home 被 tmpfs 盖住，都拦不住一个父进程已经打开、又传进来的写句柄——沙箱里一句
        # `printf x >&N` 就能改宿主文件。实测见 `verify_fd_hygiene`。
        # `subprocess` 的默认值恰好就是 True，但把安全性押在别人的默认值上是没有取证的安全；
        # 写死它，并且**不提供 pass_fds 出口**。
        close_fds=True,
    )


@dataclass
class BarrierEvidence:
    ro_bind_write_refused: bool
    ro_bind_write_stderr: str
    canary_unchanged_after_ro_bind: bool
    tmpfs_hides_canary: bool
    tmpfs_home_listing: str
    pid_namespace_isolated: bool
    sandbox_pid1: str

    @property
    def ok(self) -> bool:
        return all(
            (
                self.ro_bind_write_refused,
                self.canary_unchanged_after_ro_bind,
                self.tmpfs_hides_canary,
                self.pid_namespace_isolated,
            )
        )


CANARY_TEXT = "unbun-session-gc-canary-do-not-modify\n"


def verify_barrier(tmproot: Path) -> BarrierEvidence:
    """在**合成** host-home 上证明屏障真的拦得住写。

    这一步不能省：`bwrap` 若在某个内核上静默降级，「写失败」就会悄悄变成「写成功但我们没看」。
    正控必须用一个**真实存在且在沙箱内可见**的路径去写并要求被拒——否则「写失败」可能只是因为
    路径根本不在（`a-probe-that-never-fired-is-not-evidence-the-guard-is-broken`）。
    """
    tmproot = tmproot.resolve()
    synthetic_home = tmproot / "protected-home"
    canary = synthetic_home / ".claude" / "canary.txt"
    canary.parent.mkdir(parents=True, exist_ok=True)
    canary.write_text(CANARY_TEXT)

    probe = REAL_HOME / ".claude" / "__unbun_sandbox_probe__"

    # 变体 1：合成 home 只读挂在真实 home 的路径上。写必须被拒，canary 必须不变。
    written = run(
        ["/bin/sh", "-c", f"cat {canary_path(canary)} >/dev/null && touch {probe}"],
        tmproot=tmproot,
        home_mode="ro-bind",
        host_home_source=synthetic_home,
    )
    ro_refused = written.returncode != 0
    canary_intact = canary.read_text() == CANARY_TEXT

    # 变体 2：tmpfs 覆盖。canary 必须不可见。
    hidden = run(
        ["/bin/sh", "-c", f"ls -a {REAL_HOME}; test -e {canary_path(canary)} && echo LEAKED || echo hidden"],
        tmproot=tmproot,
        home_mode="tmpfs",
    )
    tmpfs_hides = "LEAKED" not in hidden.stdout and "hidden" in hidden.stdout

    # PID namespace：未隔离时沙箱内能读到宿主 /proc/1。
    pids = run(
        ["/bin/sh", "-c", "cat /proc/1/cmdline | tr '\\0' ' '; echo; echo PID=$$"],
        tmproot=tmproot,
        home_mode="tmpfs",
    )
    pid1 = pids.stdout.strip()
    isolated = "/sbin/init" not in pid1 and "systemd" not in pid1

    return BarrierEvidence(
        ro_bind_write_refused=ro_refused,
        ro_bind_write_stderr=written.stderr.strip(),
        canary_unchanged_after_ro_bind=canary_intact,
        tmpfs_hides_canary=tmpfs_hides,
        tmpfs_home_listing=hidden.stdout.strip(),
        pid_namespace_isolated=isolated,
        sandbox_pid1=pid1,
    )


def canary_path(canary: Path) -> str:
    """把合成 canary 的真实路径翻译成它在沙箱内的挂载后路径。"""
    synthetic_home = canary.parent.parent
    return str(REAL_HOME / canary.relative_to(synthetic_home))


@dataclass
class FdEvidence:
    inherited_write_blocked: bool
    canary_unchanged: bool
    sandbox_fd_targets: tuple[str, ...]
    leaked_fd_visible: bool

    @property
    def ok(self) -> bool:
        return self.inherited_write_blocked and self.canary_unchanged and not self.leaked_fd_visible


FD_CANARY_NAME = "fd-canary.txt"


def verify_fd_hygiene(tmproot: Path) -> FdEvidence:
    """证明**继承的可写 fd** 进不了沙箱。

    这一面是 mount / PID / capability 边界都覆盖不到的：只读 bind 约束的是**路径解析**，而一个
    已经打开的 fd 绕过路径解析。父进程若把它传下去，沙箱里 `printf x >&N` 直接改宿主文件。

    正控的歧义必须消掉（`a-probe-that-never-fired-is-not-evidence-the-guard-is-broken`）：
    「写失败」既可能是 fd 被关掉（想要的），也可能是 shell 压根没跑起来。所以除了断言写失败，
    还要枚举沙箱内 `/proc/self/fd` 的**指向**。

    按 fd **号码**判定是不行的——第一版这么写，结果沙箱里的 fd 3 是 `ls` 自己读目录的句柄，
    被误判成泄漏。判据必须是「有没有哪个 fd 指向 canary 文件」，而不是「某个号码在不在」。
    """
    tmproot = tmproot.resolve()
    canary = tmproot / FD_CANARY_NAME
    original = "untouched\n"
    canary.write_text(original)

    fd = os.open(canary, os.O_WRONLY)
    try:
        # 刻意标成可继承——若 launcher 漏了 close_fds，它就会穿进去。
        os.set_inheritable(fd, True)
        result = run(
            [
                "/bin/sh",
                "-c",
                f"printf ESCAPED >&{fd} 2>/dev/null && echo wrote || echo blocked; "
                'for f in /proc/self/fd/*; do echo "TARGET $(readlink "$f")"; done',
            ],
            tmproot=tmproot,
        )
    finally:
        os.close(fd)

    lines = [line.strip() for line in result.stdout.splitlines() if line.strip()]
    targets = tuple(line[len("TARGET "):] for line in lines if line.startswith("TARGET "))
    return FdEvidence(
        inherited_write_blocked="blocked" in lines,
        canary_unchanged=canary.read_text() == original,
        sandbox_fd_targets=targets,
        leaked_fd_visible=any(FD_CANARY_NAME in target for target in targets),
    )


@dataclass
class IpcEvidence:
    visible_sockets: tuple[str, ...]
    docker_reachable: bool
    docker_probe_output: str

    @property
    def ok(self) -> bool:
        return not self.visible_sockets and not self.docker_reachable


def verify_no_host_ipc(tmproot: Path) -> IpcEvidence:
    """枚举沙箱内**还剩几个 unix socket**，要求为 0。

    判据刻意不是「我列的那几个目录盖住了没」——那会继承我列清单时的盲区，而漏掉的恰恰是我
    当初没想到的那个面（第一版就漏了整个 socket 维度）。改为断言**补集为空**：整个沙箱里
    不该存在任何 socket。

    这条断言用得起补集形式，是因为它满足三个前提：面是封闭可枚举的（`find -type s` 能穷举）、
    预期集来自独立来源（「零」不是我从配置推出来的）、未知成员确实危险（任一宿主 socket 都
    可能是一条绕过 mount namespace 的通路）。

    docker 单独再探一次：即使 socket 计数为 0，也要证明那个**已知最危险**的通路确实断了，
    而不是只证明「我没数到」。
    """
    tmproot = tmproot.resolve()
    # 逐挂载点有界枚举，而不是一句 `find /`。
    #
    # 直接 `find / -type s` 在遮罩被移除时会去遍历 DrvFs 下的整个 Windows 文件系统，结果是
    # **超时**而不是干净报红——超时是个弱判据，它可能来自任何原因，读者无法据此判定屏障好坏。
    # 改为：从 /proc/self/mounts 取挂载点，逐个 `-xdev` 有界扫描，每个套 5 秒 `timeout`。
    #
    # **扫不完按失败处理**：未知不等于安全。某个挂载点扫超时意味着我们不知道它下面有没有
    # socket，那就必须当作有。
    # 只把**真正的超时**（`timeout` 的退出码 124）当作扫不完。
    #
    # 初版写的是 `find ... || echo TIMEOUT`——那把「find 退出非零」当成了「扫不完」，而 find 在
    # 遇到任何权限拒绝时都会退出非零。结果是每个挂载点都报 TIMEOUT，控制报出 114 个「socket」，
    # 其中一个真 socket 都没有。谓词与 hazard 又一次对不上：待判定的是「这个挂载点扫完了吗」，
    # 实际检查的是「find 有没有抱怨过什么」。
    script = (
        'while read -r _ mp _; do '
        '  timeout 5 find "$mp" -xdev -maxdepth 8 -type s 2>/dev/null; '
        '  [ $? = 124 ] && echo "TIMEOUT $mp"; '
        'done < /proc/self/mounts | head -200; '
        'echo "---DOCKER---"; '
        'docker version --format "{{.Server.Version}}" 2>&1 | head -1'
    )
    result = run(["/bin/sh", "-c", script], tmproot=tmproot, timeout=180.0)
    head, _, tail = result.stdout.partition("---DOCKER---")
    sockets = tuple(line.strip() for line in head.splitlines() if line.strip())
    probe = tail.strip()
    # daemon 可达时会回一个版本号；不可达时是 "not found" / "Cannot connect" 之类。
    reachable = bool(probe) and "not found" not in probe and "annot connect" not in probe and "such file" not in probe
    return IpcEvidence(visible_sockets=sockets, docker_reachable=reachable, docker_probe_output=probe)


def fingerprint_real_claude_dir() -> str:
    """真实 `~/.claude` 的只读清单指纹。

    **这是告警，不是防护层。** 它检测不了「同尺寸且恢复了 mtime 的内容改写」，也不构成权限
    边界。安全结论由 mount / PID / capability 边界与 `verify_barrier` 的纯 /tmp 正控支撑；
    本函数只是套件跑完后的最后一道事后核对。
    """
    digest = hashlib.sha256()
    if not REAL_CLAUDE_DIR.exists():
        return "absent"
    entries = []
    for root, dirs, files in os.walk(REAL_CLAUDE_DIR, followlinks=False):
        dirs.sort()
        for name in sorted(files):
            path = Path(root) / name
            try:
                stat = path.lstat()
            except OSError:
                continue
            entries.append(f"{path.relative_to(REAL_CLAUDE_DIR)}\t{stat.st_size}\t{stat.st_mtime_ns}")
    for line in sorted(entries):
        digest.update(line.encode("utf-8", "surrogateescape"))
        digest.update(b"\n")
    return digest.hexdigest()


def count_stale_transcripts(days: int = 30) -> int:
    """真实 `~/.claude/projects` 下 mtime 超过 `days` 天的转录数。

    这是比全目录指纹**更有鉴别力**的事后核对：默认 retention cutoff 就是 30 天，一次真 sweep
    会把它们全删光；而正常会话只新增转录，不会让这个数下降。指纹则会被本会话自己的写入淹没。
    """
    root = REAL_CLAUDE_DIR / "projects"
    if not root.exists():
        return 0
    cutoff = __import__("time").time() - days * 24 * 3600
    count = 0
    for path in root.rglob("*.jsonl"):
        try:
            if path.lstat().st_mtime < cutoff:
                count += 1
        except OSError:
            continue
    return count


if __name__ == "__main__":
    import json
    import tempfile

    with tempfile.TemporaryDirectory(dir="/tmp", prefix="unbun-sgc-barrier-") as raw:
        root = Path(raw)
        before = fingerprint_real_claude_dir()
        evidence = verify_barrier(root)
        fds = verify_fd_hygiene(root)
        ipc = verify_no_host_ipc(root)
        after = fingerprint_real_claude_dir()
        print(json.dumps(
            {
                "barrier_ok": evidence.ok and fds.ok and ipc.ok,
                "ro_bind_write_refused": evidence.ro_bind_write_refused,
                "ro_bind_write_stderr": evidence.ro_bind_write_stderr,
                "canary_unchanged_after_ro_bind": evidence.canary_unchanged_after_ro_bind,
                "tmpfs_hides_canary": evidence.tmpfs_hides_canary,
                "tmpfs_home_listing": evidence.tmpfs_home_listing,
                "pid_namespace_isolated": evidence.pid_namespace_isolated,
                "fd_inherited_write_blocked": fds.inherited_write_blocked,
                "fd_canary_unchanged": fds.canary_unchanged,
                "fd_sandbox_fd_targets": list(fds.sandbox_fd_targets),
                "fd_leaked_fd_visible": fds.leaked_fd_visible,
                "ipc_visible_socket_count": len(ipc.visible_sockets),
                "ipc_visible_sockets": list(ipc.visible_sockets[:10]),
                "ipc_docker_reachable": ipc.docker_reachable,
                "ipc_docker_probe": ipc.docker_probe_output,
                "real_claude_fingerprint_stable": before == after,
            },
            indent=2,
            ensure_ascii=False,
        ))
