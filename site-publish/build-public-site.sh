#!/usr/bin/env bash
# Builds the public site from an explicit list of files.
#
#   build-public-site.sh SOURCE_FOLDER OUTPUT_FOLDER
#
# Copies exactly the files named in SOURCE_FOLDER/site-publish/public-files.txt.
# To publish a new file, add its path to that list in sorted order (LC_ALL=C)
# and raise expected_count in test-build-public-site.sh. The site is put together
# in a temporary folder and moved to OUTPUT_FOLDER only when every check has
# passed, so a failed run leaves no output behind.
set -euo pipefail
export LC_ALL=C
unset CDPATH

fail() {
  printf 'build-public-site: error: %s\n' "$*" >&2
  exit 1
}

[[ $# -eq 2 && -n $1 && -n $2 ]] || fail "usage: build-public-site.sh SOURCE_FOLDER OUTPUT_FOLDER"

[[ -d $1 ]] || fail "source folder not found: $1"
src=$(cd -- "$1" && pwd -P)
list=$src/site-publish/public-files.txt

out_parent=$(dirname -- "$2")
[[ -d $out_parent ]] || fail "the folder that should hold the output does not exist: $out_parent"
out=$(cd -- "$out_parent" && pwd -P)/$(basename -- "$2")
if [[ -e $out || -L $out ]]; then
  [[ -d $out && ! -L $out ]] || fail "output exists and is not a folder: $2"
  out=$(cd -- "$out" && pwd -P) && inside=$(find "$out" -mindepth 1 -print -quit) ||
    fail "could not read the output folder: $2"
  [[ -z $inside ]] || fail "output folder is not empty: $2"
fi

# Read the list.
[[ -f $list && ! -L $list ]] || fail "file list is missing: $list"
[[ -s $list ]] || fail "file list is empty: $list"
tr -d '\0' < "$list" | cmp -s - "$list" || fail "file list holds a NUL byte: $list"
mapfile -t paths < "$list"

# Check every line before copying anything.
declare -A seen=()
line=0
for path in "${paths[@]}"; do
  line=$((line + 1))
  at="line $line of the file list"

  # The line itself.
  [[ -n ${path//[[:space:]]/} ]] || fail "$at is blank"
  [[ $path != [[:space:]]* && $path != *[[:space:]] ]] || fail "$at has space around the path: '$path'"
  [[ $path != *[[:cntrl:]]* ]] || fail "$at holds a control character"
  [[ $path != /* ]] || fail "$at is an absolute path: $path"
  [[ $path != *..* ]] || fail "$at holds '..': $path"
  [[ $path != *\\* ]] || fail "$at holds a backslash: $path"
  [[ $path != *[*?[]* && $path != *']'* ]] || fail "$at holds a wildcard: $path"
  [[ /$path/ != *//* && /$path/ != */./* ]] || fail "$at is not a plain path: $path"
  [[ -z ${seen[$path]+x} ]] || fail "$at is a duplicate: $path"
  seen[$path]=1

  # Paths that are never part of the site.
  lower=${path,,}
  [[ $lower != server/* ]] || fail "$at is under server/: $path"
  [[ $lower != site-publish/* ]] || fail "$at is under site-publish/: $path"
  [[ /$path != */.* ]] || fail "$at has a name starting with a dot: $path"
  case ${lower##*/} in
    dockerfile | package.json | package-lock.json | *.md) fail "$at is not a site file: $path" ;;
  esac

  # The file in the source folder.
  part=$src
  IFS=/ read -r -a names <<< "$path"
  for name in "${names[@]}"; do
    part=$part/$name
    [[ ! -L $part ]] || fail "$at is or passes through a symlink: $path"
  done
  [[ -e $src/$path ]] || fail "$at names a missing file: $path"
  [[ -f $src/$path ]] || fail "$at is not a regular file: $path"
done

# Copy into a temporary folder next to the output.
stage=$(mktemp -d "$(dirname -- "$out")/.public-site.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
for path in "${paths[@]}"; do
  mkdir -p -- "$stage/$(dirname -- "$path")"
  cp -- "$src/$path" "$stage/$path" || fail "could not copy: $path"
done

# Check that the result is the list, nothing more and nothing less.
expected=$(printf '%s\n' "${paths[@]}" | sort)
actual=$(cd -- "$stage" && find . ! -type d | sed 's|^\./||' | sort)
[[ $actual == "$expected" ]] || fail "the output does not hold exactly the listed files"
[[ -z $(find "$stage" -type d -empty -print -quit) ]] || fail "the output holds an unlisted folder"
for path in "${paths[@]}"; do
  [[ -f $stage/$path && ! -L $stage/$path ]] || fail "the output file is not a regular file: $path"
  cmp -s -- "$src/$path" "$stage/$path" || fail "the output file differs from its source: $path"
done

# Pages needs files and folders that everyone can read.
find "$stage" -type d -exec chmod 755 {} +
find "$stage" -type f -exec chmod 644 {} +

mapfile -t sorted <<< "$expected"
sums=$(cd -- "$stage" && sha256sum -- "${sorted[@]}")
sums_hash=$(printf '%s\n' "$sums" | sha256sum)
printf 'Files: %d\n%s\nSHA-256 of the list above: %s\n' "${#sorted[@]}" "$sums" "${sums_hash%% *}"

# Last step: from here on nothing can fail with the output in place.
[[ ! -d $out ]] || rmdir -- "$out" || fail "could not replace the empty output folder: $2"
mv -T -- "$stage" "$out" || fail "could not put the output in place: $2"
