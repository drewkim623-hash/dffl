#!/usr/bin/env bash
# Commit the data a workflow just built and push it to the branch, retrying.
#
#   bash publish-data.sh "<commit message>" "<rebuild commands>" <path>...
#
# Used by sleeper-poll.yml and injury-refresh.yml (weekly-data.yml keeps its
# own inline step). Stages <path>..., commits if anything changed, then up to
# PUBLISH_ATTEMPTS (default 5) times:
#   - fetch origin and rebase the commit onto it, then push;
#   - a push that fails (a transient "fatal error in commit_refs_rules", a
#     race with another push) keeps the commit and tries again after a backoff,
#     so the computed results are not thrown away;
#   - a rebase that conflicts is aborted, the tree is reset to origin and
#     <rebuild commands> rerun on top of it (they must exit 0, or this exits
#     1 with nothing pushed), then recommitted. If that rebuild happens on the
#     last attempt, one extra fetch/rebase/push pass is granted (once only),
#     so the rebuilt commit still gets a push try.
# A fetch that fails is waited out the same way. No force push, ever. Exits 1
# with ::error:: when every attempt failed.
#
# Fails loudly: a `git add`, `git commit` or `git reset --hard` that fails is
# an ::error:: and exit 1 with nothing pushed, never "Nothing changed".
# "Nothing changed" (exit 0) is decided only by `git diff --cached --quiet`
# (0 = nothing staged, 1 = changes, anything else = error), before committing.
set -uo pipefail

msg="$1"; rebuild="$2"; shift 2
branch="${GITHUB_REF_NAME:-main}"
attempts="${PUBLISH_ATTEMPTS:-5}"
backoff="${PUBLISH_BACKOFF:-10}"

# Stage and commit <path>.... Returns 0 after a commit and 1 ONLY when nothing
# is staged; any git failure exits the script 1 right here, so no caller can
# mistake it for "nothing changed".
commit() {
  if ! git add -A "$@"; then
    echo "::error::git add failed; nothing pushed."
    exit 1
  fi
  git diff --cached --quiet; local rc=$?
  if [ "$rc" -eq 0 ]; then return 1; fi
  if [ "$rc" -ne 1 ]; then
    echo "::error::git diff --cached failed (exit $rc); nothing pushed."
    exit 1
  fi
  if ! git commit -q -m "$msg"; then
    echo "::error::git commit failed; nothing pushed."
    exit 1
  fi
}

if ! commit "$@"; then
  echo "Nothing changed."
  exit 0
fi

extra=0   # 1 once the post-rebuild extra pass has been granted
i=0
while [ "$i" -lt "$attempts" ]; do
  i=$((i + 1))
  if ! git fetch origin "$branch"; then
    echo "::warning::fetch of origin/$branch failed (attempt $i of $attempts)."
  elif git rebase "origin/$branch"; then
    if git push origin "HEAD:$branch"; then
      echo "Published to $branch (attempt $i of $attempts)."
      exit 0
    fi
    echo "::warning::push to $branch failed (attempt $i of $attempts); keeping the commit and retrying."
  else
    git rebase --abort || true
    echo "::warning::rebase onto origin/$branch failed (attempt $i of $attempts); regenerating on top of it."
    if ! git reset --hard "origin/$branch"; then
      echo "::error::git reset --hard origin/$branch failed; nothing pushed."
      exit 1
    fi
    # Not inside an `if`: bash ignores set -e in a tested command.
    ( set -e; eval "$rebuild" ); rc=$?
    if [ "$rc" -ne 0 ]; then
      echo "::error::Rebuilding on top of origin/$branch failed; nothing pushed."
      exit 1
    fi
    if ! commit "$@"; then
      echo "Nothing changed on top of origin/$branch."
      exit 0
    fi
    # Rebuilt on the last attempt: no iteration would be left to push it, so
    # grant one more fetch/rebase/push pass (once, so this cannot loop).
    if [ "$i" -eq "$attempts" ] && [ "$extra" -eq 0 ]; then
      extra=1; attempts=$((attempts + 1))
    fi
  fi
  if [ "$i" -lt "$attempts" ]; then sleep $((backoff * i)); fi
done

echo "::error::Could not publish to $branch after $attempts attempts; nothing pushed."
exit 1
