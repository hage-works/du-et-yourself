/**
 * 作業場の中の git のリポジトリから、まだ GitHub にない変更だけを写し、別の Pod で元に戻す bash の文。
 * 写すのは、push していないコミット、コミットしていない変更、枝の名前と、いまいる枝。.gitignore の対象は写さない。
 */

/** 変更が大きすぎて写せなかったときの終了コード。 */
export const TOO_BIG = 3;

const SETUP = `set -euo pipefail
box=$(mktemp -d); trap 'rm -rf "$box"' EXIT
g() { git -c user.name=saved -c user.email=saved@localhost -c core.hooksPath=/dev/null "$@"; }`;

/** 標準出力に、base64 の tar.gz を書く。リポジトリがなければ何も書かない。 */
export const save = (maxBytes: number) => `${SETUP}
n=0
while IFS= read -r git; do
  repo=\${git%/.git}; here=$PWD
  n=$((n + 1)); d=$box/$n; mkdir "$d"
  printf '%s' "$repo" > "$d/path"
  cd "$repo"
  git config --get remote.origin.url > "$d/url" || true
  git for-each-ref --format='%(refname) %(objectname) %(upstream)' refs/heads > "$d/heads"
  git symbolic-ref -q HEAD > "$d/head" || git rev-parse HEAD > "$d/head"
  # いまのファイルの姿を、だれの枝でもないコミット 1 つにする。元の index は変えない。
  # 時刻も写す（-p）。写した index が新しくなると、同じ秒に同じ大きさで書き換えたファイルを、git が見落とす。
  index=$box/index
  cp -p "$(git rev-parse --git-path index)" "$index" 2>/dev/null || rm -f "$index"
  GIT_INDEX_FILE=$index g add -A
  tree=$(GIT_INDEX_FILE=$index g write-tree)
  parent=$(git rev-parse -q --verify HEAD || true)
  g update-ref refs/saved/files "$(g commit-tree "$tree" \${parent:+-p "$parent"} -m saved)"
  stash=$(git rev-parse -q --verify refs/stash >/dev/null && echo refs/stash || true)
  g bundle create -q "$d/bundle" refs/saved/files $stash --branches --not --remotes 2>/dev/null
  git update-ref -d refs/saved/files
  rm -f "$index"
  cd "$here"
done < <(find . -maxdepth 5 -name node_modules -prune -o -name .git -prune -print | sort)
[ "$n" -gt 0 ] || exit 0
size=$(du -sb "$box" | cut -f1)
if [ "$size" -gt ${maxBytes} ]; then echo "$size"; exit ${TOO_BIG}; fi
tar -C "$box" -czf - . | base64 -w0`;

/** 標準入力の base64 から戻す。途中で失敗したら、もう一度初めからやり直せる。 */
export const RESTORE = `${SETUP}
base64 -d | tar -xz -C "$box"
for d in "$box"/*/; do
  repo=$(cat "$d/path"); here=$PWD
  rm -rf -- "$repo"; mkdir -p -- "$(dirname -- "$repo")"
  if [ -s "$d/url" ]; then git clone -q --no-checkout "$(cat "$d/url")" "$repo"; else git init -q "$repo"; fi
  cd "$repo"
  git fetch -q "$d/bundle" '+refs/*:refs/restored/*'
  while read -r ref commit upstream; do
    # 枝の先が GitHub から消えていることがある。その枝だけをあきらめる。
    git update-ref "$ref" "$commit" 2>/dev/null || { echo "枝 \${ref#refs/heads/} を戻せませんでした"; continue; }
    [ -z "$upstream" ] || git branch -q --set-upstream-to="\${upstream#refs/remotes/}" "\${ref#refs/heads/}" 2>/dev/null || true
  done < "$d/heads"
  head=$(cat "$d/head")
  case $head in refs/*) git symbolic-ref HEAD "$head" ;; *) git update-ref --no-deref HEAD "$head" ;; esac
  files=$(git rev-parse refs/restored/saved/files)
  git read-tree "$files"; git checkout-index -a -f
  if git rev-parse -q --verify HEAD >/dev/null; then git reset -q; else git read-tree --empty; fi
  stash=$(git rev-parse -q --verify refs/restored/stash || true)
  [ -z "$stash" ] || git stash store -q "$stash"
  git for-each-ref --format='delete %(refname)' refs/restored | git update-ref --stdin
  cd "$here"
done`;
