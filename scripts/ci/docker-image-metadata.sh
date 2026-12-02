#!/usr/bin/env bash
# 计算一次镜像构建的版本、提交与 tag 清单，是 docker-images.yml 的唯一来源。
#
# 背景：原先 backend / frontend / app 三个 job 各自复制了一份「Prepare build metadata」，
# 取时间用 `--date=format:`（跟随提交自带时区，不是北京时间），并且 Tag 推送会覆盖 :latest。
# 现在元数据只算一次，由 prepare job 调用本脚本，其余 job 只消费它的输出。
#
# 契约：
#   main 分支       -> :<commit> 与 :latest
#   其它分支        -> 仅 :<commit>（不碰 latest）
#   严格 vX.Y.Z Tag -> :<tag commit> 与 :<vX.Y.Z>（不碰 latest）；要求 HEAD 就是 Tag 指向的
#                      提交，再用 scripts/validate-release-versions.mjs 校验全仓 9 处版本、
#                      CHANGELOG.md 章节与 main 祖先关系
#
# 输入（环境变量）：REF_TYPE / REF_NAME / IMAGE_NAMESPACE / REGISTRY / BACKEND_IMAGE /
#   FRONTEND_IMAGE / APP_IMAGE / MAIN_REF / APP_TZ / REPO_ROOT / VALIDATE_SCRIPT / CHANGELOG_SCRIPT
# 输出：逐项写入 $GITHUB_OUTPUT（未设置时打印到 stdout）。
set -euo pipefail

REPO_ROOT="${REPO_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
REGISTRY="${REGISTRY:-ghcr.io}"
IMAGE_NAMESPACE="${IMAGE_NAMESPACE:-${GITHUB_REPOSITORY_OWNER:-asheblog}}"
BACKEND_IMAGE="${BACKEND_IMAGE:-aichat-backend}"
FRONTEND_IMAGE="${FRONTEND_IMAGE:-aichat-frontend}"
APP_IMAGE="${APP_IMAGE:-aichat}"
REF_TYPE="${REF_TYPE:-}"
REF_NAME="${REF_NAME:-}"
# ${VAR-default}（非 :-）：显式空串保持为空（Tag 分支据此 fail closed），未设置时才回退 origin/main。
MAIN_REF="${MAIN_REF-origin/main}"
APP_TZ="${APP_TZ:-Asia/Shanghai}"
VALIDATE_SCRIPT="${VALIDATE_SCRIPT:-scripts/validate-release-versions.mjs}"
CHANGELOG_SCRIPT="${CHANGELOG_SCRIPT:-scripts/extract-release-notes.mjs}"

fail() { printf '::error::%s\n' "$1" >&2; exit 1; }
notice() { printf '::notice::%s\n' "$1"; }

cd "$REPO_ROOT" || fail "无法进入仓库根目录: $REPO_ROOT"
[ -f package.json ] || fail "缺少 package.json（REPO_ROOT=$REPO_ROOT）"

version="$(node -p "require('./package.json').version" 2>/dev/null || true)"
[ -n "$version" ] || fail "无法从根 package.json 读取 version"

if [ -z "$REF_TYPE" ]; then
  REF_TYPE="branch"
  REF_NAME="${REF_NAME:-$(git rev-parse --abbrev-ref HEAD)}"
fi

kind=""
tag=""
commit=""

case "$REF_TYPE" in
  tag)
    tag="$REF_NAME"
    tag_commit="$(git rev-parse -q --verify "refs/tags/${tag}^{commit}" || true)"
    [ -n "$tag_commit" ] || fail "仓库中不存在 Tag ${tag:-<空>}（请先推送该 Tag）"
    head_commit="$(git rev-parse -q --verify 'HEAD^{commit}' || true)"
    [ -n "$head_commit" ] || fail "无法解析当前 HEAD 提交"
    # 版本清单从工作树读取：HEAD 必须就是 Tag 指向的提交，否则校验与构建会跨提交。
    [ "$head_commit" = "$tag_commit" ] \
      || fail "工作树 HEAD ($head_commit) 不是 Tag $tag 指向的提交 ($tag_commit)，拒绝用其它提交的版本清单发版"
    # 严格 Tag 与全仓 9 处版本一致性统一交给发布校验脚本，本脚本不再重复正则与版本清单。
    node "$VALIDATE_SCRIPT" "$tag" >/dev/null \
      || fail "Tag $tag 未通过 $VALIDATE_SCRIPT（Tag 必须严格匹配 vX.Y.Z，且全仓 9 处版本一致）"
    node "$CHANGELOG_SCRIPT" --tag "$tag" --version "$version" --check-only >/dev/null \
      || fail "CHANGELOG.md 缺少非空的 ## $tag 章节"
    [ -n "$MAIN_REF" ] || fail "Tag 构建必须提供 MAIN_REF 以校验提交已合入 main"
    git rev-parse -q --verify "${MAIN_REF}^{commit}" >/dev/null \
      || fail "找不到 ${MAIN_REF}，无法校验 Tag 是否已合入 main（CI 需先 git fetch origin main）"
    git merge-base --is-ancestor "$tag_commit" "$MAIN_REF" \
      || fail "Tag $tag 的提交 $tag_commit 尚未进入 ${MAIN_REF}，拒绝发布未合入 main 的镜像"
    commit="$tag_commit"
    kind="release"
    ;;
  branch)
    commit="$(git rev-parse -q --verify 'HEAD^{commit}' || true)"
    [ -n "$commit" ] || fail "无法解析当前 HEAD 提交"
    if [ "$REF_NAME" = "main" ]; then
      kind="main"
    else
      kind="branch"
      notice "分支 ${REF_NAME} 只推送 :${commit}，不推送 :latest（latest 只属于 main）"
    fi
    ;;
  *)
    fail "不支持的 REF_TYPE: $REF_TYPE（仅支持 branch / tag）"
    ;;
esac

# 北京时间为构建展示口径：--date=format 沿用提交自带时区，必须用 format-local。
short_sha="$(git rev-parse --short=7 "$commit")"
commit_at="$(TZ="$APP_TZ" git show -s --format=%cd --date=format-local:'%Y-%m-%d %H:%M' "$commit")"
[ -n "$commit_at" ] || fail "无法解析提交 $commit 的提交时间"
app_version="v${version} · ${commit_at} · ${short_sha}"

namespace_lc="$(printf '%s' "$IMAGE_NAMESPACE" | tr '[:upper:]' '[:lower:]')"
[ -n "$namespace_lc" ] || fail "IMAGE_NAMESPACE 为空，无法拼出镜像名"
backend_image="${REGISTRY}/${namespace_lc}/${BACKEND_IMAGE}"
frontend_image="${REGISTRY}/${namespace_lc}/${FRONTEND_IMAGE}"
app_image="${REGISTRY}/${namespace_lc}/${APP_IMAGE}"

# release 只产 sha + vX.Y.Z；main 产 sha + latest；其它分支只产 sha。
build_tags() {
  local image="$1"
  case "$kind" in
    release) printf '%s:%s\n%s:%s\n' "$image" "$commit" "$image" "$tag" ;;
    main) printf '%s:%s\n%s:%s\n' "$image" "$commit" "$image" "latest" ;;
    *) printf '%s:%s\n' "$image" "$commit" ;;
  esac
}

backend_tags="$(build_tags "$backend_image")"
frontend_tags="$(build_tags "$frontend_image")"
app_tags="$(build_tags "$app_image")"

emit_output() {
  local name="$1" value="$2"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    {
      printf '%s<<EOF\n' "$name"
      printf '%s\n' "$value"
      printf 'EOF\n'
    } >> "$GITHUB_OUTPUT"
  else
    printf '%s=%s\n' "$name" "$value"
  fi
}

emit_output version "$version"
emit_output commit "$commit"
emit_output short_sha "$short_sha"
emit_output commit_at "$commit_at"
emit_output app_version "$app_version"
emit_output kind "$kind"
emit_output tag "$tag"
emit_output backend_image "$backend_image"
emit_output frontend_image "$frontend_image"
emit_output app_image "$app_image"
emit_output backend_tags "$backend_tags"
emit_output frontend_tags "$frontend_tags"
emit_output app_tags "$app_tags"

printf 'resolved %s (kind=%s) commit=%s version=%s\n' "$app_version" "$kind" "$commit" "$version"
printf 'backend tags:\n%s\n' "$backend_tags"
