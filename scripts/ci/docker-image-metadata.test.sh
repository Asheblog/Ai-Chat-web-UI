#!/usr/bin/env bash
# Docker 镜像元数据脚本与 .github/workflows/docker-images.yml 的契约回归测试。
# 覆盖：北京时间、Tag 严格性委托 scripts/validate-release-versions.mjs（全仓 9 处）、
# HEAD 必须等于 tag commit、CHANGELOG、main 祖先、latest 只属于 main、digest 固定与工作流结构。
# 运行：bash scripts/ci/docker-image-metadata.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"
METADATA_SCRIPT="$REPO_ROOT/scripts/ci/docker-image-metadata.sh"
WORKFLOW="$REPO_ROOT/.github/workflows/docker-images.yml"
# 本机（Git for Windows）不解析 IANA 时区名，用等价固定偏移 CST-8 断言 +08:00 结果；CI 走默认 Asia/Shanghai。
TEST_TZ="${TEST_TZ:-CST-8}"

PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); printf "  ok   %s\n" "$1"; }
fail() { FAIL=$((FAIL + 1)); printf "  FAIL %s\n       %s\n" "$1" "${2:-}"; }
assert_eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1" "expected [$3] actual [$2]"; fi; }
assert_ne() { if [ "$2" != "$3" ]; then pass "$1"; else fail "$1" "must differ from [$3]"; fi; }
assert_contains() { case "$2" in *"$3"*) pass "$1" ;; *) fail "$1" "missing [$3] in [$2]" ;; esac; }
assert_not_contains() { case "$2" in *"$3"*) fail "$1" "unexpected [$3] in [$2]" ;; *) pass "$1" ;; esac; }
assert_status() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1" "expected exit $3 actual $2"; fi; }
assert_nonzero() { if [ "$2" -ne 0 ]; then pass "$1"; else fail "$1" "expected non-zero exit"; fi; }

TMPROOT="$(mktemp -d "${TMPDIR:-/tmp}/aichat-docker-meta-XXXXXX")"
TMP_DIRS=()
remove_tree() {
  local target="$1"
  case "$target" in
    "$TMPROOT"|"$TMPROOT"/*) chmod -R u+w -- "$target" 2>/dev/null || true; rm -r -- "$target" 2>/dev/null || true ;;
    *) printf "skip unsafe removal: %s\n" "$target" >&2 ;;
  esac
}
cleanup() {
  local dir
  for dir in "${TMP_DIRS[@]:-}"; do [ -n "$dir" ] && remove_tree "$dir"; done
  remove_tree "$TMPROOT"
}
trap cleanup EXIT

# --- fixtures -------------------------------------------------------------

# 造出 validate-release-versions.mjs 需要的 9 处版本来源，fixture 保持最小。
write_repo_versions() { # $1=dir $2=version
  local dir="$1" version="$2"
  mkdir -p "$dir/packages/shared" "$dir/packages/backend/src/constants" \
    "$dir/packages/frontend/src/lib" "$dir/packages/desktop" "$dir/packages/mobile" "$dir/scripts"
  printf "{\"name\":\"aichat\",\"version\":\"%s\"}\n" "$version" > "$dir/package.json"
  printf "{\"name\":\"@aichat/shared\",\"version\":\"%s\"}\n" "$version" > "$dir/packages/shared/package.json"
  printf "{\"name\":\"@aichat/backend\",\"version\":\"%s\"}\n" "$version" > "$dir/packages/backend/package.json"
  printf "{\"name\":\"@aichat/frontend\",\"version\":\"%s\"}\n" "$version" > "$dir/packages/frontend/package.json"
  printf "{\"name\":\"@aichat/desktop\",\"version\":\"%s\"}\n" "$version" > "$dir/packages/desktop/package.json"
  printf "{\"name\":\"@aichat/mobile\",\"version\":\"%s\"}\n" "$version" > "$dir/packages/mobile/package.json"
  printf "{\"expo\":{\"version\":\"%s\",\"android\":{\"package\":\"com.aichat.mobile\",\"versionCode\":8},\"ios\":{\"bundleIdentifier\":\"com.aichat.mobile\",\"buildNumber\":\"8\"}}}\n" "$version" > "$dir/packages/mobile/app.json"
  printf "export const APP_SEMVER = \"%s\"\n" "$version" > "$dir/packages/backend/src/constants/version.ts"
  printf "export const APP_RELEASE_VERSION = \"%s\"\n" "$version" > "$dir/packages/frontend/src/lib/app-meta.ts"
  cp "$REPO_ROOT/scripts/validate-release-versions.mjs" "$dir/scripts/validate-release-versions.mjs"
  cp "$REPO_ROOT/scripts/extract-release-notes.mjs" "$dir/scripts/extract-release-notes.mjs"
}

write_changelog() { # $1=dir $2=章节版本（空串表示只有其它章节）
  if [ -n "$2" ]; then
    printf "# 更新日志\n\n## v%s · 2026-12-02\n\n- 测试章节\n" "$2" > "$1/CHANGELOG.md"
  else
    printf "# 更新日志\n\n## v0.0.1 · 2026-12-02\n\n- 其它章节\n" > "$1/CHANGELOG.md"
  fi
}

make_fixture_dir() {
  local dir
  dir="$(mktemp -d "$TMPROOT/fixture-XXXXXX")"
  TMP_DIRS+=("$dir")
  (
    cd "$dir" || exit 1
    git init -q -b main .
    git config user.email ci@example.com
    git config user.name CI
    git config commit.gpgsign false
  ) || return 1
  printf "%s" "$dir"
}

commit_fixture() { # $1=dir $2=提交说明
  (
    cd "$1" || exit 1
    git add -A
    GIT_AUTHOR_DATE="2026-12-02T15:14:00+0000" GIT_COMMITTER_DATE="2026-12-02T15:14:00+0000" \
      git commit -qm "${2:-init}"
  )
}

new_fixture() { # $1=version $2=CHANGELOG 章节版本（缺省同 $1）
  local dir
  dir="$(make_fixture_dir)" || return 1
  write_repo_versions "$dir" "$1"
  write_changelog "$dir" "${2-$1}"
  commit_fixture "$dir" || return 1
  printf "%s" "$dir"
}

run_metadata() { # $1=fixture，其余为 "KEY=VALUE" 形式的环境变量
  local dir="$1"
  shift
  META_OUTPUT_FILE="$dir/github-output.txt"
  : > "$META_OUTPUT_FILE"
  (
    cd "$dir" || exit 1
    env REPO_ROOT="$dir" GITHUB_OUTPUT="$META_OUTPUT_FILE" APP_TZ="$TEST_TZ" "$@" bash "$METADATA_SCRIPT"
  ) > "$dir/run.stdout" 2> "$dir/run.stderr"
  META_STATUS=$?
}

read_output() { # $1=文件 $2=输出名
  sed -n "/^$2<<EOF\$/,/^EOF\$/p" "$1" | sed "1d;\$d"
}

flat() { printf "%s\n" "$1" | tr "\n" "|"; }
output_or_empty() { local v; v="$(read_output "$META_OUTPUT_FILE" "$1")"; printf "%s" "$v"; }

echo "== 脚本契约：$(basename "$METADATA_SCRIPT") =="
if [ ! -f "$METADATA_SCRIPT" ]; then
  fail "metadata 脚本存在" "缺少 $METADATA_SCRIPT"
else
  pass "metadata 脚本存在"
fi
assert_contains "Tag 门禁复用发布校验脚本" "$(cat "$METADATA_SCRIPT")" "validate-release-versions.mjs"
assert_not_contains "脚本不再自带 Tag 正则" "$(cat "$METADATA_SCRIPT")" "STRICT_RELEASE_TAG_RE"

# 1) main 分支：latest + sha，无发版前置条件
F="$(new_fixture 2.2.0)"
run_metadata "$F" REF_TYPE=branch REF_NAME=main IMAGE_NAMESPACE=AsheBlog
assert_status "main 分支成功" "$META_STATUS" 0
assert_eq "main 分支 latest+sha" "$(flat "$(output_or_empty backend_tags)")" "ghcr.io/asheblog/aichat-backend:$(git -C "$F" rev-parse HEAD)|ghcr.io/asheblog/aichat-backend:latest|"
assert_not_contains "main 分支无 vX.Y.Z 标签" "$(flat "$(output_or_empty backend_tags)")" ":v2.2.0"
assert_eq "APP_VERSION 形态" "$(output_or_empty app_version)" "v2.2.0 · 2026-12-02 23:14 · $(git -C "$F" rev-parse --short=7 HEAD)"
assert_eq "kind=main" "$(output_or_empty kind)" main

# 2) 非 main 分支：只产 sha，不产 latest，也不要求版本/CHANGELOG
F="$(new_fixture 2.2.0 0.0.1)"
run_metadata "$F" REF_TYPE=branch REF_NAME=feature/x
assert_status "功能分支成功" "$META_STATUS" 0
assert_not_contains "功能分支不产 latest" "$(flat "$(output_or_empty backend_tags)")" ":latest"
assert_contains "功能分支产 sha" "$(flat "$(output_or_empty frontend_tags)")" "aichat-frontend:$(git -C "$F" rev-parse HEAD)"

# 3) 严格 Tag（先 checkout 到 Tag）：sha + vX.Y.Z，绝不产 latest
F="$(new_fixture 2.2.0)"
git -C "$F" tag v2.2.0
git -C "$F" checkout -q v2.2.0
run_metadata "$F" REF_TYPE=tag REF_NAME=v2.2.0 MAIN_REF=main
assert_status "严格 Tag 成功" "$META_STATUS" 0
assert_eq "严格 Tag 只产 sha 与 vX.Y.Z" "$(flat "$(output_or_empty backend_tags)")" "ghcr.io/asheblog/aichat-backend:$(git -C "$F" rev-parse HEAD)|ghcr.io/asheblog/aichat-backend:v2.2.0|"
assert_not_contains "Tag 不产 latest" "$(flat "$(output_or_empty backend_tags)")" ":latest"
assert_eq "kind=release" "$(output_or_empty kind)" release
assert_eq "app 镜像同源 tags" "$(flat "$(output_or_empty app_tags)")" "ghcr.io/asheblog/aichat:$(git -C "$F" rev-parse HEAD)|ghcr.io/asheblog/aichat:v2.2.0|"

# 4) Tag 提交必须来自 tag 本身，不受 GITHUB_SHA 干扰
F="$(new_fixture 2.2.0)"
git -C "$F" tag v2.2.0
git -C "$F" checkout -q v2.2.0
run_metadata "$F" REF_TYPE=tag REF_NAME=v2.2.0 MAIN_REF=main GITHUB_SHA=deadbeefdeadbeefdeadbeefdeadbeefdeadbeef
assert_status "忽略 GITHUB_SHA 仍成功" "$META_STATUS" 0
assert_eq "commit 指向 tag 实际提交" "$(output_or_empty commit)" "$(git -C "$F" rev-parse HEAD)"
assert_not_contains "tags 不含 GITHUB_SHA" "$(flat "$(output_or_empty backend_tags)")" "deadbeef"

# 5) 版本不一致（根 package.json）
F="$(new_fixture 2.2.0)"
git -C "$F" tag v2.2.1
git -C "$F" checkout -q v2.2.1
run_metadata "$F" REF_TYPE=tag REF_NAME=v2.2.1 MAIN_REF=main
assert_nonzero "版本不一致失败" "$META_STATUS"
assert_contains "版本不一致报错可定位到文件" "$(cat "$F/run.stderr")" "package.json"

# 6) 非严格 Tag
F="$(new_fixture 2.2.0)"
git -C "$F" tag v2.2
git -C "$F" checkout -q v2.2
run_metadata "$F" REF_TYPE=tag REF_NAME=v2.2 MAIN_REF=main
assert_nonzero "非严格 Tag 失败" "$META_STATUS"
assert_contains "非严格 Tag 报错" "$(cat "$F/run.stderr")" "vX.Y.Z"

# 7) CHANGELOG 缺少对应章节
F="$(new_fixture 2.2.0 2.1.0)"
git -C "$F" tag v2.2.0
git -C "$F" checkout -q v2.2.0
run_metadata "$F" REF_TYPE=tag REF_NAME=v2.2.0 MAIN_REF=main
assert_nonzero "缺少 CHANGELOG 章节失败" "$META_STATUS"
assert_contains "CHANGELOG 报错" "$(cat "$F/run.stderr")" "CHANGELOG"

# 8) Tag 未进入 main
F="$(new_fixture 2.2.0)"
(
  cd "$F" || exit 1
  git checkout -q -b side
  printf "x\n" > side.txt
  git add side.txt
  GIT_AUTHOR_DATE="2026-12-02T16:00:00+0000" GIT_COMMITTER_DATE="2026-12-02T16:00:00+0000" git commit -qm side
  git tag v2.2.0
)
git -C "$F" checkout -q v2.2.0
run_metadata "$F" REF_TYPE=tag REF_NAME=v2.2.0 MAIN_REF=main
assert_nonzero "Tag 未合入 main 失败" "$META_STATUS"
assert_contains "祖先校验报错" "$(cat "$F/run.stderr")" "main"

# 9) 北京时间必须来自 format-local（提交自带 +0000，仍应渲染 +08:00）
F="$(new_fixture 2.2.0)"
run_metadata "$F" REF_TYPE=branch REF_NAME=main
assert_eq "北京时间按本地时区渲染" "$(output_or_empty commit_at)" "2026-12-02 23:14"

# 10) 附注 Tag 同样解析到其提交
F="$(new_fixture 2.2.0)"
(
  cd "$F" || exit 1
  git tag -a v2.2.0 -m "release v2.2.0"
)
git -C "$F" checkout -q v2.2.0
run_metadata "$F" REF_TYPE=tag REF_NAME=v2.2.0 MAIN_REF=main
assert_status "附注 Tag 成功" "$META_STATUS" 0
assert_eq "附注 Tag 解析到提交" "$(output_or_empty commit)" "$(git -C "$F" rev-parse HEAD)"

# 11) Tag 指向 main 上的较早提交仍然允许（发布修正场景）
F="$(new_fixture 2.2.0)"
git -C "$F" tag v2.2.0
(
  cd "$F" || exit 1
  printf "next\n" > README.md
  git add README.md
  GIT_AUTHOR_DATE="2026-12-02T17:00:00+0000" GIT_COMMITTER_DATE="2026-12-02T17:00:00+0000" git commit -qm next
)
git -C "$F" checkout -q v2.2.0
run_metadata "$F" REF_TYPE=tag REF_NAME=v2.2.0 MAIN_REF=main
assert_status "Tag 指向较早 main 提交成功" "$META_STATUS" 0
assert_eq "较早 Tag 的 commit 取自 Tag" "$(output_or_empty commit)" "$(git -C "$F" rev-parse v2.2.0^{commit})"
assert_ne "较早 Tag 不等于 main 最新提交" "$(output_or_empty commit)" "$(git -C "$F" rev-parse main)"

# 12) HEAD 与 Tag 指向的提交不一致时拒绝（重跑跨提交护栏）
F="$(new_fixture 2.2.0)"
git -C "$F" tag v2.2.0
(
  cd "$F" || exit 1
  printf "later\n" > README.md
  git add README.md
  GIT_AUTHOR_DATE="2026-12-02T18:00:00+0000" GIT_COMMITTER_DATE="2026-12-02T18:00:00+0000" git commit -qm later
)
run_metadata "$F" REF_TYPE=tag REF_NAME=v2.2.0 MAIN_REF=main
assert_nonzero "HEAD 与 Tag 不一致时拒绝" "$META_STATUS"
assert_contains "拒绝信息指出 HEAD" "$(cat "$F/run.stderr")" "HEAD"
assert_eq "拒绝时不写任何镜像 tag" "$(output_or_empty backend_tags)" ""

# 13) 非根版本漂移（前端 app-meta.ts 常量）
F="$(make_fixture_dir)"
write_repo_versions "$F" 2.2.0
write_changelog "$F" 2.2.0
printf "export const APP_RELEASE_VERSION = \"2.1.9\"\n" > "$F/packages/frontend/src/lib/app-meta.ts"
commit_fixture "$F"
git -C "$F" tag v2.2.0
git -C "$F" checkout -q v2.2.0
run_metadata "$F" REF_TYPE=tag REF_NAME=v2.2.0 MAIN_REF=main
assert_nonzero "前端常量漂移失败" "$META_STATUS"
assert_contains "漂移报错指向前端常量文件" "$(cat "$F/run.stderr")" "app-meta.ts"

# 14) 非根版本漂移（移动端 app.json expo.version）
F="$(make_fixture_dir)"
write_repo_versions "$F" 2.2.0
write_changelog "$F" 2.2.0
printf "{\"expo\":{\"version\":\"2.1.9\",\"android\":{\"package\":\"com.aichat.mobile\",\"versionCode\":8},\"ios\":{\"bundleIdentifier\":\"com.aichat.mobile\",\"buildNumber\":\"8\"}}}\n" > "$F/packages/mobile/app.json"
commit_fixture "$F"
git -C "$F" tag v2.2.0
git -C "$F" checkout -q v2.2.0
run_metadata "$F" REF_TYPE=tag REF_NAME=v2.2.0 MAIN_REF=main
assert_nonzero "移动端版本漂移失败" "$META_STATUS"
assert_contains "漂移报错指向 app.json" "$(cat "$F/run.stderr")" "app.json"

echo "== 工作流结构：$(basename "$WORKFLOW") =="
tmp_workflow="$(cat "$WORKFLOW")"
assert_eq "元数据脚本只被调用一次" "$(grep -c "bash scripts/ci/docker-image-metadata.sh" "$WORKFLOW")" 1
assert_eq "不再有重复的 Prepare build metadata" "$(grep -c "Prepare build metadata" "$WORKFLOW")" 0
assert_eq "工作流内不再直接出现 latest" "$(grep -c ":latest" "$WORKFLOW")" 0
assert_eq "github.sha 只用于 prepare 的事件提交" "$(grep -c "github.sha" "$WORKFLOW")" 1
assert_contains "prepare checkout 用事件提交" "$tmp_workflow" "github.event_name == "
assert_contains "prepare checkout 兜底所选 ref" "$tmp_workflow" "&& github.sha || github.ref"
assert_contains "backend 依赖 prepare" "$tmp_workflow" "needs: prepare"
assert_contains "app 依赖 prepare/backend/frontend" "$tmp_workflow" "needs: [prepare, backend, frontend]"
assert_contains "合成镜像按 digest 固定上游" "$tmp_workflow" "needs.backend.outputs.digest"
assert_contains "合成镜像按 digest 固定前端" "$tmp_workflow" "needs.frontend.outputs.digest"
assert_contains "backend 输出 digest" "$tmp_workflow" "digest: \${{ steps.push.outputs.digest }}"
assert_contains "后端 APP_VERSION 来自 prepare" "$tmp_workflow" "APP_VERSION=\${{ needs.prepare.outputs.app_version }}"
assert_contains "镜像 revision 用解析后的提交" "$tmp_workflow" "org.opencontainers.image.revision=\${{ needs.prepare.outputs.commit }}"
assert_contains "冒烟镜像 tag 契约保留" "$tmp_workflow" "bash ./scripts/ci/smoke-backend-python-runtime.sh aichat-backend:ci-smoke"

printf "\n通过 %d 项，失败 %d 项\n" "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
