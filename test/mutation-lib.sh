# Sourced by test/mutation_*.sh. `mut_sandbox` moves the run into a throwaway copy of the project, so a mutation run that
# is killed (SIGKILL, a closed terminal, a crash: anything the EXIT trap cannot catch) can never leave a broken file in
# the real tree. The worst a killed run leaves is a kp-mutation-* folder in the temp directory.
mut_sandbox() {
  local src; src="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)" || exit 1
  MUT_TREE=$(mktemp -d "${TMPDIR:-/tmp}/kp-mutation-XXXXXX") || exit 1
  cp -r "$src/app" "$src/electron" "$src/scripts" "$src/test" "$src/package.json" "$MUT_TREE/" || exit 1
  ln -s "$src/node_modules" "$MUT_TREE/node_modules"
  mkdir -p "$MUT_TREE/native" && ln -s "$src/native/build" "$MUT_TREE/native/build"   # the CPU worker, run read-only
  cd "$MUT_TREE" || exit 1
}
