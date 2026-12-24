#!/usr/bin/env bash
# Tests for build-public-site.sh and for the workflow that runs it. Plain bash,
# temporary folders only.
#
#   bash site-publish/test-build-public-site.sh
set -uo pipefail
export LC_ALL=C
unset CDPATH

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
root=$(cd -- "$here/.." && pwd -P)
build=$here/build-public-site.sh
list_name=site-publish/public-files.txt
example=site-publish/publish-public-site.yml.example
workflow=.github/workflows/publish-public-site.yml

# Change this together with public-files.txt when a file is added or removed.
expected_count=25

work=$(mktemp -d) || exit 1
trap 'rm -rf -- "$work"' EXIT

passed=0
failed=0
pass() { passed=$((passed + 1)); printf 'ok      %s\n' "$1"; }
flunk() {
  failed=$((failed + 1))
  printf 'NOT OK  %s\n' "$1"
  [[ -z ${2-} ]] || printf '%s\n' "$2" | sed 's/^/        /'
}
# check NAME COMMAND...: passes when the command does.
check() {
  local name=$1 output
  shift
  if output=$("$@" 2>&1); then pass "$name"; else flunk "$name" "$output"; fi
}

files_in() { (cd -- "$1" && find . ! -type d | sed 's|^\./||' | sort); }

# ---- Links ----

# html_part FILE markup|code: the HTML outside, or the code inside, its script
# elements, on one line and without HTML comments.
html_part() {
  tr '\n' ' ' < "$1" | awk -v want="$2" '
    function put(kind, part) { if (kind == want) printf "%s ", part }
    {
      text = $0
      while (1) {
        low = tolower(text)
        script = index(low, "<script")
        comment = index(low, "<!--")
        if (comment && (!script || comment < script)) {
          put("markup", substr(text, 1, comment - 1))
          stop = index(substr(low, comment + 4), "-->")
          if (!stop) { text = ""; break }
          text = substr(text, comment + 4 + stop + 2)
        } else if (script) {
          stop = index(substr(low, script), ">")
          if (!stop) break
          put("markup", substr(text, 1, script + stop - 1))
          text = substr(text, script + stop)
          stop = index(tolower(text), "</script")
          if (!stop) { put("code", text); text = ""; break }
          put("code", substr(text, 1, stop - 1))
          text = substr(text, stop)
        } else break
      }
      put("markup", text)
    }'
}

# Every src, href and url() value in one HTML or CSS file. From inline scripts
# it takes only src and href set to one plain quoted path: anything else there
# is code, not an address.
refs_in() {
  local file=$1 markup
  local attr='(^|[^[:alnum:]_-])(src|href)[[:space:]]*=[[:space:]]*'
  local plain='[[:alnum:]_./%?&=#-]+'
  if [[ $file == *.css ]]; then
    markup=$(tr '\n' ' ' < "$file" | sed -E 's,/\*([^*]|\*+[^*/])*\*+/, ,g')
  else
    markup=$(html_part "$file" markup)
    grep -oiE "$attr(\"[^\"]*\"|'[^']*')" <<< "$markup" | sed -E "s/^[^\"']*[\"'](.*)[\"']\$/\1/"
    grep -oiE "$attr[^[:space:]\"'>]+" <<< "$markup" | sed -E 's/^[^=]*=[[:space:]]*//'
    html_part "$file" code | grep -oE "$attr(\"$plain\"|'$plain')[[:space:]]*([^+[:space:]]|\$)" |
      sed -E "s/^[^\"']*[\"']([^\"']*)[\"'].*\$/\1/"
  fi
  grep -oiE "(^|[^[:alnum:]_-])url\([^)]*\)" <<< "$markup" |
    sed -E "s/^[^(]*\([[:space:]]*[\"']?//; s/[\"']?[[:space:]]*\)\$//"
  return 0
}

# Prints each local link in a built site that does not lead to a file in it.
# Fails when there is one, or when no local link was found at all.
links_resolve() {
  local site file ref path target host='' found=0 broken=0
  site=$(cd -- "$1" && pwd -P) || return 1
  [[ ! -f $site/CNAME ]] || host=$(tr -d '[:space:]' < "$site/CNAME")
  while IFS= read -r file; do
    while IFS= read -r ref; do
      path=$ref
      # Full addresses on the site's own host count as local.
      if [[ -n $host && $path =~ ^(https?:)?//"$host"([/?#].*)?$ ]]; then
        path=/${BASH_REMATCH[2]#/}
      fi
      path=${path%%#*}
      path=${path%%\?*}
      [[ -n $path ]] || continue
      [[ $path != //* && ! $path =~ ^[A-Za-z][A-Za-z0-9+.-]*: ]] || continue
      found=$((found + 1))
      path=$(printf '%b' "${path//%/\\x}")
      if [[ $path == /* ]]; then target=$site$path; else target=$(dirname -- "$site/$file")/$path; fi
      [[ $target != */ ]] || target=${target}index.html
      target=$(realpath -m -- "$target")
      [[ -d $target ]] && target=$target/index.html
      if [[ $target != "$site"/* || ! -f $target ]]; then
        broken=$((broken + 1))
        printf '%s: %s\n' "$file" "$ref"
      fi
    done < <(refs_in "$site/$file")
  done < <(files_in "$site" | grep -iE '\.(html?|css)$')
  [[ $found -gt 0 ]] || echo 'no local link found'
  [[ $found -gt 0 && $broken -eq 0 ]]
}

# ---- The real tree ----

same_files() { diff <(sort "$root/$list_name") <(files_in "$1"); }
same_bytes() {
  local path
  while IFS= read -r path || [[ -n $path ]]; do
    cmp -- "$root/$path" "$1/$path" || return 1
  done < "$root/$list_name"
}
count_is() { local n; n=$(files_in "$1" | wc -l); echo "found $n files"; [[ $n -eq $2 ]]; }
prints_sums() {
  local sums
  sums=$(cd -- "$2" && files_in . | xargs -d '\n' sha256sum --)
  grep -qxF "Files: $expected_count" "$1" || { echo 'no file count'; return 1; }
  diff <(printf '%s\n' "$sums") <(grep -E '^[0-9a-f]{64}  ' "$1") || return 1
  grep -qF "$(printf '%s\n' "$sums" | sha256sum | cut -d' ' -f1)" "$1" || { echo 'no list hash'; return 1; }
}

echo '# The real tree'
check 'the list is sorted' sort -c "$root/$list_name"
site=$work/site
if bash "$build" "$root" "$site" > "$work/report" 2>&1; then
  pass 'the real tree builds'
else
  flunk 'the real tree builds' "$(cat "$work/report")"
fi
mkdir -p "$site"
check "the output holds exactly $expected_count files" count_is "$site" "$expected_count"
check 'the output holds exactly the listed files' same_files "$site"
check 'every output file equals its source byte for byte' same_bytes "$site"
check 'the count, the SHA-256 list and its own hash are printed' prints_sums "$work/report" "$site"
check 'every local src, href and url() leads to a file in the output' links_resolve "$site"

# The same tree with files that are not on the list.
copy=$work/copy
mkdir "$copy"
(shopt -s dotglob nullglob; for item in "$root"/*; do
  [[ ${item##*/} == .git ]] || cp -R -- "$item" "$copy/"
done)
mkdir -p "$copy/server"
echo new > "$copy/unlisted.html"
echo new > "$copy/assets/unlisted.js"
echo new > "$copy/server/unlisted.js"
check 'the tree with unlisted files builds' bash "$build" "$copy" "$work/copy-site"
mkdir -p "$work/copy-site"
check 'unlisted files at the root, in assets/ and in server/ stay out' same_files "$work/copy-site"

# ---- A small tree for the failure cases ----

new_case() {
  dir=$(mktemp -d "$work/case.XXXXXX")
  src=$dir/src
  list=$src/$list_name
  mkdir -p "$src/site-publish" "$src/.github" "$src/assets" "$src/server" "$src/docs" "$src/.hidden" "$dir/out"
  echo '<a href="assets/page.css">x</a>' > "$src/index.html"
  echo 'body{}' > "$src/assets/page.css"
  local extra
  for extra in server/app.js docs/Dockerfile docs/package.json docs/Package-Lock.JSON docs/Notes.Md \
    README.md .hidden/page.html .github/page.html .env site-publish/tool.sh; do
    echo x > "$src/$extra"
  done
  cp -R "$src/server" "$src/Server"
  cp -R "$src/site-publish" "$src/Site-Publish"
  printf 'assets/page.css\nindex.html\n' > "$list"
}

# fails_with NAME MESSAGE: the build of the current case must fail for the
# expected reason and leave nothing next to or in the output folder. The time
# limit turns a build that hangs, as on a named pipe, into a failed test.
fails_with() {
  local output status left
  output=$(PATH=${shim:+$shim:}$PATH timeout 30 bash "$build" "$src" "$dir/out/site" 2>&1)
  status=$?
  left=$(find "$dir/out" -mindepth 1)
  if [[ $status -eq 0 ]]; then
    flunk "$1" 'the build did not fail'
  elif [[ $output != *"error: "*"$2"* ]]; then
    flunk "$1" "failed without the message '$2': $output"
  elif [[ -n $left ]]; then
    flunk "$1" "left behind: $left"
  else
    pass "$1"
  fi
}

# refuses_line NAME LINE MESSAGE: adds one line to a good list.
refuses_line() {
  new_case
  printf '%b\n' "$2" >> "$list"
  fails_with "$1" "$3"
}

echo '# Working small tree'
new_case
check 'the small tree builds' bash "$build" "$src" "$dir/out/site"
new_case
mkdir "$dir/out/site"
check 'an empty output folder is accepted' bash "$build" "$src" "$dir/out/site"
new_case
printf 'assets/page.css\nindex.html' > "$list"
check 'a list without a final newline builds' bash "$build" "$src" "$dir/out/site"
check 'its last file is in the output' test -f "$dir/out/site/index.html"
new_case
chmod 600 "$src/index.html"
(umask 077; bash "$build" "$src" "$dir/out/site" > /dev/null 2>&1)
readable() { [[ -f $1/index.html && -z $(find "$1" -type f ! -perm 644 -o -type d ! -perm 755) ]]; }
check 'output files and folders are readable by everyone' readable "$dir/out/site"

echo '# The list'
new_case; rm "$list"
fails_with 'missing list' 'file list is missing'
new_case; : > "$list"
fails_with 'empty list' 'file list is empty'
refuses_line 'duplicate' 'index.html' 'is a duplicate'
refuses_line 'blank line' '' 'is blank'
refuses_line 'line of spaces' '  ' 'is blank'
refuses_line 'space before a path' ' README.txt' 'has space around'
refuses_line 'space after a path' 'README.txt ' 'has space around'
refuses_line 'Windows line ending' 'README.txt\r' 'has space around'
refuses_line 'control character' 'a\001b' 'control character'
refuses_line 'NUL byte' 'a\0000b' 'NUL byte'
refuses_line 'absolute path' '/etc/hostname' 'is an absolute path'
refuses_line '.. at the start' '../src/index.html' "holds '..'"
refuses_line '.. inside a path' 'assets/../index.html' "holds '..'"
refuses_line 'backslash' 'assets\\\\page.css' 'holds a backslash'
refuses_line 'wildcard *' 'assets/*' 'holds a wildcard'
refuses_line 'wildcard ?' 'index.htm?' 'holds a wildcard'
refuses_line 'wildcard [' 'index.htm[l]' 'holds a wildcard'
refuses_line 'second spelling with ./' './index.html' 'is not a plain path'
refuses_line 'second spelling with //' 'assets//page.css' 'is not a plain path'

echo '# Paths that are never part of the site'
refuses_line 'under server/' 'server/app.js' 'is under server/'
refuses_line 'under Server/' 'Server/app.js' 'is under server/'
refuses_line 'under site-publish/' 'site-publish/tool.sh' 'is under site-publish/'
refuses_line 'under Site-Publish/' 'Site-Publish/tool.sh' 'is under site-publish/'
refuses_line 'the list itself' "$list_name" 'is under site-publish/'
refuses_line 'under a dot folder' '.hidden/page.html' 'starting with a dot'
refuses_line 'under .github/' '.github/page.html' 'starting with a dot'
refuses_line 'dot file' '.env' 'starting with a dot'
refuses_line 'Dockerfile' 'docs/Dockerfile' 'is not a site file'
refuses_line 'package.json' 'docs/package.json' 'is not a site file'
refuses_line 'package-lock.json, other letter case' 'docs/Package-Lock.JSON' 'is not a site file'
refuses_line 'Markdown at the root' 'README.md' 'is not a site file'
refuses_line 'Markdown, other letter case' 'docs/Notes.Md' 'is not a site file'

echo '# Files in the source folder'
refuses_line 'missing file' 'gone.html' 'names a missing file'
refuses_line 'folder' 'assets' 'is not a regular file'
new_case; mkfifo "$src/pipe"; echo pipe >> "$list"
fails_with 'named pipe' 'is not a regular file'
new_case; ln -s index.html "$src/link.html"; echo link.html >> "$list"
fails_with 'symlink' 'symlink'
new_case; ln -s nowhere "$src/link.html"; echo link.html >> "$list"
fails_with 'broken symlink' 'symlink'
new_case; ln -s assets "$src/linked"; echo linked/page.css >> "$list"
fails_with 'file below a symlinked folder' 'symlink'
new_case; mkdir "$src/deep"; ln -s ../assets "$src/deep/linked"; echo deep/linked/page.css >> "$list"
fails_with 'file below a nested symlinked folder' 'symlink'

# use_stand_in COMMAND BODY: the build finds this script in place of COMMAND.
use_stand_in() {
  shim=$dir/bin
  mkdir "$shim"
  printf '#!/usr/bin/env bash\ntarget=${!#}\n%s\n' "$2" > "$shim/$1"
  chmod +x "$shim/$1"
}

echo '# The output folder'
# These start with something at the output path, which must stay as it was.
refuses_output() {
  local output before after
  before=$(cd "$dir/out" && ls -lR)
  output=$(PATH=${shim:+$shim:}$PATH bash "$build" "$src" "$dir/out/site" 2>&1) && { echo 'the build did not fail'; return 1; }
  after=$(cd "$dir/out" && ls -lR)
  [[ $output == *"$1"* ]] || { echo "unexpected message: $output"; return 1; }
  [[ $before == "$after" ]] || { echo 'the output path changed'; return 1; }
}
new_case; mkdir "$dir/out/site"; echo old > "$dir/out/site/old.html"
check 'output folder with a file in it' refuses_output 'output folder is not empty'
new_case; mkdir "$dir/out/site"; echo old > "$dir/out/site/.old"
check 'output folder with a hidden file in it' refuses_output 'output folder is not empty'
new_case; echo old > "$dir/out/site"
check 'output path is a file' refuses_output 'is not a folder'
new_case; mkdir "$dir/elsewhere"; ln -s ../elsewhere "$dir/out/site"
check 'output path is a symlink' refuses_output 'is not a folder'

new_case; mkdir "$dir/out/site"; use_stand_in find 'exit 1'
check 'output folder that cannot be read' refuses_output 'could not read the output folder'
new_case; mkdir "$dir/out/site"; use_stand_in rmdir 'exit 1'
check 'output folder that cannot be replaced' refuses_output 'could not replace the empty output folder'
new_case; use_stand_in mv 'exit 1'
fails_with 'output that cannot be put in place' 'could not put the output in place'
# Here a file turns up in the output folder just before the move.
new_case; mkdir "$dir/out/site"; use_stand_in rmdir 'echo x > "$target/other"'
keeps_out_of_used_folder() {
  local output
  output=$(PATH=$shim:$PATH bash "$build" "$src" "$dir/out/site" 2>&1) && { echo 'the build did not fail'; return 1; }
  [[ $output == *'could not put the output in place'* ]] || { echo "unexpected message: $output"; return 1; }
  [[ $(files_in "$dir/out") == site/other ]] || { echo 'something was left behind'; return 1; }
}
check 'output folder that fills up during the build' keeps_out_of_used_folder
shim=
new_case; mkdir "$dir/out/site"
builds_in_dot() { (cd "$1/out/site" && bash "$build" "$1/src" .) && [[ -f $1/out/site/index.html ]]; }
check 'the empty current folder is accepted as output' builds_in_dot "$dir"

echo '# The arguments'
refuses_arguments() {
  local message=$1 output
  shift
  output=$(bash "$build" "$@" 2>&1) && { echo 'the build did not fail'; return 1; }
  [[ $output == *"error: $message"* ]] || { echo "unexpected message: $output"; return 1; }
  [[ -z $(find "$dir/out" -mindepth 1) ]] || { echo 'something was left behind'; return 1; }
}
new_case
check 'no output folder given' refuses_arguments 'usage:' "$src"
check 'missing source folder' refuses_arguments 'source folder not found' "$dir/gone" "$dir/out/site"
check 'missing parent of the output folder' refuses_arguments 'the folder that should hold the output' \
  "$src" "$dir/out/gone/site"

echo '# The finished output'
# A stand-in cp makes the copy go wrong; the last argument is the target.
real_cp=$(command -v cp)
use_cp() { use_stand_in cp "$1"; }
new_case; use_cp "'$real_cp' \"\$@\"; echo x > \"\$(dirname \"\$target\")/extra.html\""
fails_with 'extra file in the output' 'does not hold exactly the listed files'
new_case; use_cp "[[ \$target == *index.html ]] || '$real_cp' \"\$@\""
fails_with 'listed file absent from the output' 'does not hold exactly the listed files'
new_case; use_cp "'$real_cp' \"\$@\"; mkdir -p \"\$(dirname \"\$target\")/extra\""
fails_with 'extra folder in the output' 'holds an unlisted folder'
new_case; use_cp "'$real_cp' \"\$@\"; echo x >> \"\$target\""
fails_with 'changed file in the output' 'differs from its source'
new_case; use_cp "ln -s '$src/index.html' \"\$target\""
fails_with 'symlink in the output' 'is not a regular file'
new_case; use_cp 'exit 1'
fails_with 'copy that fails' 'could not copy'
shim=

echo '# The link check itself'
finds_broken() {
  local output
  output=$(links_resolve "$1") && { echo 'the broken link was not found'; return 1; }
  [[ $output == *"$2"* ]] || { echo "unexpected result: $output"; return 1; }
}
# link_case NAME FILE TEXT BROKEN: TEXT in FILE holds the broken link BROKEN.
link_case() {
  dir=$(mktemp -d "$work/links.XXXXXX")
  mkdir "$dir/assets"
  echo www.example.com > "$dir/CNAME"
  echo '<a href="index.html">x</a>' > "$dir/index.html"
  printf '%s\n' "$3" >> "$dir/$2"
  check "$1" finds_broken "$dir" "$4"
}
link_case 'broken href' index.html '<a href="gone.html#top">x</a>' gone.html
link_case 'broken src in single quotes' index.html "<img src='assets/gone.png'>" assets/gone.png
link_case 'broken src without quotes' index.html '<script src=gone.js></script>' gone.js
link_case 'broken link after a script' index.html '<script>a < b</script><img src=gone.png>' gone.png
link_case 'broken link after a comment' index.html '<!-- old --><img src=gone.png>' gone.png
link_case 'broken path set in a script' index.html "<script>location.href = 'gone.html';</script>" gone.html
link_case 'broken url() in a style' index.html '<p style="background:url(gone.png)">x</p>' gone.png
link_case 'broken url() in CSS' assets/page.css 'body{background:url( "gone.png" )}' gone.png
link_case 'broken path from the root' index.html '<a href="/gone/">x</a>' /gone/
link_case 'broken address on the own host' index.html '<a href="https://www.example.com/gone.html">x</a>' gone.html
link_case 'link that leaves the site' index.html '<a href="../secret.html">x</a>' ../secret.html
dir=$(mktemp -d "$work/links.XXXXXX")
mkdir "$dir/assets"
echo www.example.com > "$dir/CNAME"
echo 'a{b:url(../index.html?v=1)} /* url(old.png) */' > "$dir/assets/page.css"
cat > "$dir/index.html" <<'HTML'
<a href="https://www.example.com">x</a> <a href="/">x</a> <a href="#top">x</a> <a href="mailto:a@example.com">x</a>
<a href="//other.example/x.js">x</a> <a href="./assets/page%2Ecss">x</a> <img src="data:image/gif;base64,AA==">
<script>a.href = b.c; a.src=d; a.src = 'assets/' + n + '.jpg'; a.href = "index.html";</script>
<script>h = '<img src="' + u + '">'; h = `<img src="${u}">`; h = '<img src="assets/a' + n + '.jpg">';</script>
<!-- <a href="old.html">x</a> <script src="old.js"></script> -->
HTML
check 'good links and outside links are accepted' links_resolve "$dir"

# ---- The workflow ----

# The lines of a workflow file that are not comments.
workflow_lines() { grep -vE '^[[:space:]]*#' "$1/$example"; }

# Each of these takes a source folder and looks at the example file in it.
# Every site-publish/ path in it must be a file that is executable or run with
# bash.
runs_real_scripts() {
  local use path found=0 bad=0
  while IFS= read -r use; do
    found=$((found + 1))
    path=site-publish/${use#*site-publish/}
    if [[ ! -f $1/$path ]]; then
      bad=1; echo "not a file: $path"
    elif [[ ! $use =~ ^bash[[:space:]] && ! -x $1/$path ]]; then
      bad=1; echo "not executable and not run with bash: $path"
    fi
  done < <(workflow_lines "$1" | sed -E 's/[[:space:]]#.*//' | grep -oE "(bash[[:space:]]+)?(\./)?site-publish/[^[:space:]\"';|&)]*")
  [[ $found -gt 0 ]] || echo 'no site-publish/ path found'
  [[ $found -gt 0 && $bad -eq 0 ]]
}

# Every "uses:" must name an actions/* action by its full commit SHA.
pins_official_actions() {
  local uses bad
  uses=$(workflow_lines "$1" | grep -E "(^|[^[:alnum:]_-])uses[\"']?[[:space:]]*:")
  [[ -n $uses ]] || { echo 'no uses: found'; return 1; }
  bad=$(grep -vE '^[[:space:]]*(- +)?uses: +actions/[A-Za-z0-9._/-]+@[0-9a-f]{40}([[:space:]]+#.*)?$' <<< "$uses")
  [[ -z $bad ]] || { printf 'not an actions/* action with a full SHA: %s\n' "$bad"; return 1; }
}

# The workflow, where there is one, must be the example file.
workflow_is_example() {
  [[ -e $1/$workflow || -L $1/$workflow ]] || return 0
  [[ ! -L $1/$workflow ]] || { echo "a symlink, not a file: $workflow"; return 1; }
  cmp -- "$1/$example" "$1/$workflow"
}

echo '# The workflow'
check 'every site-publish/ path in the example is there and can be run' runs_real_scripts "$root"
check 'every action in the example is official and pinned to a full SHA' pins_official_actions "$root"
if [[ -e $root/$workflow || -L $root/$workflow ]]; then
  check 'the workflow is identical to the example' workflow_is_example "$root"
else
  printf 'skip    the workflow is identical to the example (%s is not there)\n' "$workflow"
fi

echo '# The workflow checks themselves'
# workflow_case TEXT: a small source folder with TEXT as the example.
workflow_case() {
  dir=$(mktemp -d "$work/workflow.XXXXXX")
  mkdir -p "$dir/site-publish" "$dir/.github/workflows"
  echo : > "$dir/site-publish/plain.sh"
  echo : > "$dir/site-publish/program.sh"
  chmod 644 "$dir/site-publish/plain.sh"
  chmod 755 "$dir/site-publish/program.sh"
  printf '%s\n' "$1" > "$dir/$example"
}
# refuses MESSAGE CHECK: CHECK must fail for the current case with MESSAGE.
refuses() {
  local output
  output=$("$2" "$dir" 2>&1) && { echo 'the fault was not found'; return 1; }
  [[ $output == *"$1"* ]] || { echo "unexpected result: $output"; return 1; }
}
sha=0123456789abcdef0123456789abcdef01234567
workflow_case $'run: bash site-publish/plain.sh .\nrun: ./site-publish/program.sh # not site-publish/gone.sh\n# site-publish/gone.sh'
check 'scripts that can be run are accepted' runs_real_scripts "$dir"
workflow_case 'run: bash site-publish/gone.sh .'
check 'missing script' refuses 'not a file: site-publish/gone.sh' runs_real_scripts
workflow_case 'run: site-publish/plain.sh .'
check 'script that is not executable' refuses 'not executable' runs_real_scripts
workflow_case 'run: true'
check 'no script at all' refuses 'no site-publish/ path found' runs_real_scripts
workflow_case "- uses: actions/checkout@$sha # v1.2.3"$'\nstatuses: read\n# uses: other/action@v1'
check 'pinned official action is accepted' pins_official_actions "$dir"
workflow_case "uses: other/checkout@$sha"
check 'action from someone else' refuses 'not an actions/* action' pins_official_actions
workflow_case 'uses: actions/checkout@v7 # v7.0.1'
check 'action pinned to a tag' refuses 'not an actions/* action' pins_official_actions
workflow_case "uses: actions/checkout@${sha%?}"
check 'action pinned to a short SHA' refuses 'not an actions/* action' pins_official_actions
workflow_case "- {\"uses\": other/checkout@$sha}"
check 'action in another YAML style' refuses 'not an actions/* action' pins_official_actions
workflow_case 'run: true'
check 'no action at all' refuses 'no uses: found' pins_official_actions
check 'no workflow is accepted' workflow_is_example "$dir"
cp "$dir/$example" "$dir/$workflow"
check 'workflow identical to the example is accepted' workflow_is_example "$dir"
echo '# edited' >> "$dir/$workflow"
check 'workflow that differs from the example' refuses 'EOF' workflow_is_example
ln -sf "../../$example" "$dir/$workflow"
check 'workflow that is a symlink to the example' refuses 'a symlink' workflow_is_example

printf '\n%d passed, %d failed\n' "$passed" "$failed"
[[ $failed -eq 0 ]]
