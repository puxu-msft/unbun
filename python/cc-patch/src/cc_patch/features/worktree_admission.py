from cc_patch.features import register
from cc_patch.features.site_grammar import ParsedSite, SiteFeature, SiteSpec, skip_identifier


NAME_EMPTY_ANCHOR = b"and dashes`)}}function "
NAME_EMPTY_CLEAN = b"!"
NAME_EMPTY_PATCHED = b" "
MANAGED_ROOT_ANCHOR = b"} cannot be a worktree managed by Claude Code."
MANAGED_ROOT_CLEAN = b"helper(repo)"
MANAGED_ROOT_PATCHED = b"repo||helper"
MANAGED_ANCHOR = b"}. Switching from this session is limited to worktrees managed by Claude Code (created under .claude/worktrees/ of this repository)."
MANAGED_CLEAN = b"startsWith"
MANAGED_PATCHED = b"valueOf   "
PERMISSION_ANCHOR = b"a model-supplied worktree outside .claude/worktrees/"
PERMISSION_CLEAN = b"!"
PERMISSION_PATCHED = b" "
PROMPT_ANCHOR = b" of the same repository, and from a pinned agent the switch only affects this agent, not the parent session."
PROMPT_CLEAN = b"must be a worktree under \\`.claude/worktrees/\\`"
PROMPT_PATCHED = b"may be any Git-registered linked worktree      "
GIT_TARGET_ANCHOR = b"redirects git to the shared checkout via ${"
GIT_TARGET_CLEAN = b"guard(d,w)"
GIT_TARGET_PATCHED = b"guard(w,w)"
# 锚点必须带上 `: cwd=${`：模板字面量在 bun 的字符串表里是分段存储的，不含插值标记，因此这一段只在真正的源码中出现，可排除字符串表里的同文副本。
SHELL_EXEC_ANCHOR = b"blocked shell exec: command redirects git into the shared checkout: cwd=${"
SHELL_EXEC_CLEAN = b"if(v)"
SHELL_EXEC_PATCHED = b"if(0)"

_IDENTIFIER_BYTES = set(b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$")


def _always_false(length: int) -> bytes | None:
    """与 `<verdict>` 等长的恒假表达式。取反次数的奇偶决定真假。"""
    if length < 1:
        return None
    negations = length - 1
    return b"!" * negations + (b"1" if negations % 2 == 1 else b"0")


def _parse_shell_exec_guard(data: bytes, anchor_offset: int) -> ParsedSite | None:
    # `if(<verdict>)` 里的标识符会被恒假表达式覆盖，无法从站点自身恢复；解析器改从紧邻且从不被改写的 `let <verdict>=r==="bash"?` 声明取回该名字，reverse 才能逐字节还原。
    lower = max(0, anchor_offset - 320)
    marker_offset = data.rfind(b":null;if(", lower, anchor_offset)
    if marker_offset == -1:
        return None
    core_offset = marker_offset + len(b":null;")

    declaration_end = data.rfind(b'=r==="bash"?', lower, marker_offset)
    if declaration_end == -1:
        return None
    identifier_start = declaration_end
    while identifier_start > lower and data[identifier_start - 1] in _IDENTIFIER_BYTES:
        identifier_start -= 1
    if identifier_start == declaration_end or identifier_start < 4:
        return None
    if data[identifier_start - 4 : identifier_start] != b"let ":
        return None
    verdict = data[identifier_start:declaration_end]

    falsey = _always_false(len(verdict))
    if falsey is None:
        return None
    clean = b"if(" + verdict + b")"
    patched = b"if(" + falsey + b")"
    if len(clean) != len(patched):
        return None

    # 拒绝分支的形状必须是 `if(<verdict>)return <log>(`；否则锚点落在别处，不可改写。
    if data[core_offset + len(clean) : core_offset + len(clean) + 7] != b"return ":
        return None
    return ParsedSite(core_offset, clean, patched)


def _replace_unique(value: bytes, old: bytes, new: bytes) -> bytes | None:
    offset = value.find(old)
    if offset == -1 or value.find(old, offset + len(old)) != -1:
        return None
    return value[:offset] + new + value[offset + len(old) :]


def _parse_name_empty(data: bytes, anchor_offset: int) -> ParsedSite | None:
    lower = max(0, anchor_offset - 900)
    function_offset = data.rfind(b"function ", lower, anchor_offset)
    if function_offset == -1:
        return None
    function_name_start = function_offset + len(b"function ")
    function_name_end = skip_identifier(data, function_name_start, anchor_offset)
    if function_name_end is None or data[function_name_end : function_name_end + 1] != b"(":
        return None
    parameter_start = function_name_end + 1
    parameter_end = skip_identifier(data, parameter_start, anchor_offset)
    if (
        parameter_end is None
        or parameter_end - parameter_start != 1
        or data[parameter_end : parameter_end + 2] != b"){"
    ):
        return None
    parameter = data[parameter_start:parameter_end]

    loop_offset = data.find(b"for(let ", parameter_end + 2, anchor_offset)
    if loop_offset == -1:
        return None
    segment_start = loop_offset + len(b"for(let ")
    segment_end = skip_identifier(data, segment_start, anchor_offset)
    if segment_end is None:
        return None
    segment = data[segment_start:segment_end]
    loop_tail = b" of " + parameter + b'.split("/")){'
    if data[segment_end : segment_end + len(loop_tail)] != loop_tail:
        return None

    dot_clean = b"if(" + segment + b'==="."||' + segment + b'==="..")throw Error('
    dot_patched = b"if(" + segment + b'=="."||' + segment + b'=="..")throw Error('
    core_offset = data.find(b"if(", segment_end + len(loop_tail), anchor_offset)
    if core_offset == -1:
        return None
    dot_is_clean = data[core_offset : core_offset + len(dot_clean)] == dot_clean
    dot_is_patched = data[core_offset : core_offset + len(dot_patched)] == dot_patched
    if not dot_is_clean and not dot_is_patched:
        return None

    git_prefix = b"if(" + segment + b'.toLowerCase().replace(/\\.+$/,"")'
    git_offset = data.find(git_prefix, core_offset, anchor_offset)
    if git_offset == -1:
        return None
    git_operator_offset = git_offset + len(git_prefix)
    git_clean = b'===".git")throw Error('
    git_patched = b'==".git")throw Error('
    git_is_clean = data[git_operator_offset : git_operator_offset + len(git_clean)] == git_clean
    git_is_patched = data[git_operator_offset : git_operator_offset + len(git_patched)] == git_patched
    if not git_is_clean and not git_is_patched:
        return None

    guard_offset = data.rfind(b"if(", git_operator_offset, anchor_offset)
    if guard_offset == -1:
        return None
    clean_guard_prefix = b"if(!"
    patched_guard_prefix = b"if(" + parameter + b"&&!"
    guard_is_clean = data[guard_offset : guard_offset + len(clean_guard_prefix)] == clean_guard_prefix
    guard_is_patched = data[guard_offset : guard_offset + len(patched_guard_prefix)] == patched_guard_prefix
    if not guard_is_clean and not guard_is_patched:
        return None
    regex_start = guard_offset + len(clean_guard_prefix if guard_is_clean else patched_guard_prefix)
    regex_end = skip_identifier(data, regex_start, anchor_offset)
    if regex_end is None:
        return None
    regex = data[regex_start:regex_end]
    guard_tail = (
        b".test("
        + segment
        + b'))throw Error(`Invalid worktree name "${'
        + parameter
        + b'}": each "/"-separated segment must be non-empty and contain only letters, digits, dots, underscores, and dashes`)'
    )
    if data[regex_end : regex_end + len(guard_tail)] != guard_tail:
        return None

    all_clean = dot_is_clean and git_is_clean and guard_is_clean
    all_patched = dot_is_patched and git_is_patched and guard_is_patched
    if not all_clean and not all_patched:
        return None
    observed = data[core_offset:regex_end]
    dot_clean_token = segment + b'==="."||' + segment + b'===".."'
    dot_patched_token = segment + b'=="."||' + segment + b'==".."'
    git_clean_token = b'===".git"'
    git_patched_token = b'==".git"'
    clean_guard_token = b"if(!" + regex
    patched_guard_token = b"if(" + parameter + b"&&!" + regex
    clean = observed
    patched = observed
    if all_clean:
        patched = _replace_unique(patched, dot_clean_token, dot_patched_token)
        patched = None if patched is None else _replace_unique(patched, git_clean_token, git_patched_token)
        patched = None if patched is None else _replace_unique(patched, clean_guard_token, patched_guard_token)
    else:
        clean = _replace_unique(clean, dot_patched_token, dot_clean_token)
        clean = None if clean is None else _replace_unique(clean, git_patched_token, git_clean_token)
        clean = None if clean is None else _replace_unique(clean, patched_guard_token, clean_guard_token)
    if clean is None or patched is None or len(clean) != len(patched):
        return None
    return ParsedSite(core_offset, clean, patched)


def _parse_managed_root(data: bytes, anchor_offset: int) -> ParsedSite | None:
    lower = max(0, anchor_offset - 700)
    missing = data.rfind(b" does not exist, so ", lower, anchor_offset)
    template_open = data.rfind(b"${", lower, missing) if missing != -1 else -1
    template_close = (
        data.find(b"}", template_open + 2, missing) if template_open != -1 else -1
    )
    if missing == -1 or template_open == -1 or template_close == -1:
        return None
    managed = data[template_open + 2 : template_close]
    if not managed or skip_identifier(managed, 0, len(managed)) != len(managed):
        return None
    declaration = b"let " + managed + b"="
    declaration_offset = data.rfind(declaration, lower, template_open)
    if declaration_offset == -1:
        return None
    core_offset = declaration_offset + len(declaration)
    first_end = skip_identifier(data, core_offset, template_open)
    if first_end is None:
        return None
    first = data[core_offset:first_end]
    if data[first_end : first_end + 1] == b"(":
        second_end = skip_identifier(data, first_end + 1, template_open)
        if second_end is None or data[second_end : second_end + 1] != b")":
            return None
        second = data[first_end + 1 : second_end]
        clean = data[core_offset : second_end + 1]
        patched = second + b"||" + first
    elif data[first_end : first_end + 2] == b"||":
        second_end = skip_identifier(data, first_end + 2, template_open)
        if second_end is None:
            return None
        second = data[first_end + 2 : second_end]
        clean = second + b"(" + first + b")"
        patched = data[core_offset:second_end]
    else:
        return None
    if len(clean) != len(patched):
        return None
    realpath = b".realpath(" + managed + b")"
    if data.find(realpath, core_offset, template_open) == -1:
        return None
    return ParsedSite(core_offset, clean, patched)


def _parse_managed(data: bytes, anchor_offset: int) -> int | None:
    lower = max(0, anchor_offset - 320)
    clean_offset = data.rfind(MANAGED_CLEAN, lower, anchor_offset)
    patched_offset = data.rfind(MANAGED_PATCHED, lower, anchor_offset)
    core_offset = max(clean_offset, patched_offset)
    if core_offset < lower or data[core_offset - 1 : core_offset] != b".":
        return None
    if data[core_offset + len(MANAGED_CLEAN) : core_offset + len(MANAGED_CLEAN) + 1] != b"(":
        return None
    condition = data.rfind(b"if(!", lower, core_offset)
    if condition == -1:
        return None
    throwing = data.find(b"throw new ", core_offset, anchor_offset)
    if throwing == -1:
        return None
    return core_offset


def _parse_permission(data: bytes, anchor_offset: int) -> int | None:
    lower = max(0, anchor_offset - 1_600)
    method = data.rfind(b"async checkPermissions(", lower, anchor_offset)
    if method == -1:
        return None
    branch = data.find(b"if(", method, anchor_offset)
    if branch == -1:
        return None
    core_offset = branch + 3
    if data[core_offset : core_offset + 1] not in (PERMISSION_CLEAN, PERMISSION_PATCHED):
        return None
    receiver_end = skip_identifier(data, core_offset + 1, anchor_offset)
    if receiver_end is None:
        return None
    tail = b'.path)return{behavior:"allow"'
    if data[receiver_end : receiver_end + len(tail)] != tail:
        return None
    return core_offset


def _parse_prompt(_data: bytes, anchor_offset: int) -> int | None:
    core_offset = anchor_offset - len(PROMPT_CLEAN)
    return None if core_offset < 0 else core_offset


def _parse_git_explicit_target(data: bytes, anchor_offset: int) -> ParsedSite | None:
    lower = max(0, anchor_offset - 220)
    loop_offset = data.rfind(b"for(let{flag:", lower, anchor_offset)
    if loop_offset == -1:
        return None
    flag_start = loop_offset + len(b"for(let{flag:")
    flag_end = skip_identifier(data, flag_start, anchor_offset)
    if flag_end is None or data[flag_end : flag_end + 5] != b",dir:":
        return None
    dir_start = flag_end + 5
    dir_end = skip_identifier(data, dir_start, anchor_offset)
    if dir_end is None or data[dir_end : dir_end + 3] != b"}of":
        return None
    condition_offset = data.find(b")if(", dir_end, anchor_offset)
    if condition_offset == -1:
        return None
    core_offset = condition_offset + 4
    guard_end = skip_identifier(data, core_offset, anchor_offset)
    if guard_end is None or data[guard_end : guard_end + 1] != b"(":
        return None
    guard = data[core_offset:guard_end]
    first_start = guard_end + 1
    first_end = skip_identifier(data, first_start, anchor_offset)
    if first_end is None or data[first_end : first_end + 1] != b",":
        return None
    second_start = first_end + 1
    second_end = skip_identifier(data, second_start, anchor_offset)
    if second_end is None or data[second_end : second_end + 1] != b")":
        return None
    directory = data[dir_start:dir_end]
    first = data[first_start:first_end]
    worktree = data[second_start:second_end]
    clean = guard + b"(" + directory + b"," + worktree + b")"
    patched = guard + b"(" + worktree + b"," + worktree + b")"
    if first not in (directory, worktree) or len(clean) != len(patched):
        return None
    return ParsedSite(core_offset, clean, patched)


SITES = (
    SiteSpec(
        "name-empty-normalization",
        True,
        NAME_EMPTY_ANCHOR,
        NAME_EMPTY_CLEAN,
        NAME_EMPTY_PATCHED,
        _parse_name_empty,
    ),
    SiteSpec(
        "managed-root-fallback",
        True,
        MANAGED_ROOT_ANCHOR,
        MANAGED_ROOT_CLEAN,
        MANAGED_ROOT_PATCHED,
        _parse_managed_root,
    ),
    SiteSpec("managed-location", True, MANAGED_ANCHOR, MANAGED_CLEAN, MANAGED_PATCHED, _parse_managed),
    SiteSpec("permission-auto-allow", True, PERMISSION_ANCHOR, PERMISSION_CLEAN, PERMISSION_PATCHED, _parse_permission),
    SiteSpec("tool-prompt", True, PROMPT_ANCHOR, PROMPT_CLEAN, PROMPT_PATCHED, _parse_prompt),
    SiteSpec(
        "git-explicit-target",
        False,
        GIT_TARGET_ANCHOR,
        GIT_TARGET_CLEAN,
        GIT_TARGET_PATCHED,
        _parse_git_explicit_target,
    ),
    SiteSpec(
        "shell-exec-git-guard",
        True,
        SHELL_EXEC_ANCHOR,
        SHELL_EXEC_CLEAN,
        SHELL_EXEC_PATCHED,
        _parse_shell_exec_guard,
    ),
)

FEATURE = SiteFeature(
    name="worktree-admission",
    title="Registered worktree admission",
    description="Allow EnterWorktree to enter any Git-registered worktree in its existing repository scope, and let a worktree-isolated session run the git commands the built-in shell guard refuses because it cannot statically verify them.",
    requires=["source-exec"],
    sites=SITES,
)
register(FEATURE)
