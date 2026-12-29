#!/bin/sh
# Publishes the current local version to https://jazpaj.github.io/above-the-norm/ (branch gh-pages),
# without touching main or the live site. Run after: node _generator/build_site.mjs
set -e
cd "$(dirname "$0")/.."
root=$(pwd); tmp=$(mktemp -d); out="$tmp/site"; mkdir "$out"
node _generator/build_preview.mjs "$out"
export GIT_DIR="$root/.git" GIT_INDEX_FILE="$tmp/index"
git read-tree HEAD
git ls-files -z | grep -zv '^assets/' | git update-index -z --force-remove --stdin
# Product photos in use, including ones not on main yet.
node -e 'for (const p of JSON.parse(require("fs").readFileSync("_generator/products.json","utf8"))) for (const i of p.images) process.stdout.write("assets/products/"+i+"\0")' | GIT_WORK_TREE="$root" git update-index -z --add --stdin
cd "$out"
find . -type f | sed 's#^\./##' | tr '\n' '\0' | GIT_WORK_TREE="$out" git update-index -z --add --stdin
tree=$(git write-tree)
parent=$(git ls-remote origin refs/heads/gh-pages | cut -f1)
commit=$(printf 'Preview\n\nCo-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>\n' | git commit-tree "$tree" ${parent:+-p "$parent"})
git -c http.postBuffer=524288000 push origin "$commit:refs/heads/gh-pages"
echo "Preview commit $commit"
