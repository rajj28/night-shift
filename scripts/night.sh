#!/usr/bin/env bash
# A login shell runs ~/.bash_logout on exit, whose failure would replace our exit code.
if shopt -q login_shell; then
  exec bash "$0" "$@"
fi

set -e

cd "$(dirname "$0")/.."

NVM_SH="${NVM_DIR:-$HOME/.nvm}/nvm.sh"
if [ -f "$NVM_SH" ]; then
  # shellcheck disable=SC1090
  . "$NVM_SH" >/dev/null 2>&1 || true
  nvm use 24 >/dev/null 2>&1 || true
fi

case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *) PATH="$HOME/.local/bin:$PATH" ;;
esac
export PATH

if ! command -v node >/dev/null 2>&1; then
  echo "night.sh: node is not on PATH. Install Node.js 22.18 or newer." >&2
  exit 2
fi
if ! command -v tirion >/dev/null 2>&1; then
  echo "night.sh: tirion is not on PATH. Install Tirion in $HOME/.local/bin." >&2
  exit 2
fi

if ! node --env-file-if-exists=.env -e '
const fs = require("node:fs");
const names = ["GITHUB_TOKEN_FILE", "SONAR_TOKEN_FILE"];
if (process.env.SARVAM_KEY_FILE !== undefined && process.env.SARVAM_KEY_FILE !== "") names.push("SARVAM_KEY_FILE");
for (const name of names) {
  const value = process.env[name];
  let ok = typeof value === "string" && value.trim() !== "";
  if (ok) {
    try {
      const stat = fs.statSync(value);
      fs.accessSync(value, fs.constants.R_OK);
      ok = stat.isFile() && stat.size > 0;
    } catch {
      ok = false;
    }
  }
  if (!ok) {
    console.error(`night.sh: ${name} is not set or does not name a readable non-empty file.`);
    process.exit(2);
  }
}
'; then
  exit 2
fi

run_night() {
  node --env-file-if-exists=.env src/cli.ts night "$@"
}

set +e
run_night "$@"
code=$?
set -e

if [ "$code" -eq 21 ]; then
  args=()
  for arg in "$@"; do
    if [ "$arg" != "--continue" ]; then
      args+=("$arg")
    fi
  done
  exec node --env-file-if-exists=.env src/cli.ts night "${args[@]}"
fi

exit "$code"
