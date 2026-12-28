#!/bin/sh
set -eu

REPOSITORY="${NINEROUTER_REPO:-bonelag/9router}"

step() {
  printf '\033[36m==> %s\033[0m\n' "$1"
}

die() {
  printf '\033[31mError: %s\033[0m\n' "$1" >&2
  exit 1
}

existing_parent_dir() {
  dir=$1
  while [ -n "$dir" ] && [ ! -e "$dir" ]; do
    parent=$(dirname "$dir")
    [ "$parent" = "$dir" ] && break
    dir=$parent
  done
  printf '%s\n' "$dir"
}

is_9router_path() {
  candidate=$1
  [ -n "$candidate" ] || return 1
  [ -f "$candidate/cli.js" ] || return 1
  [ -f "$candidate/package.json" ] || return 1
  node -e '
    const fs = require("fs");
    const path = process.argv[1];
    const pkg = JSON.parse(fs.readFileSync(path, "utf8"));
    process.exit(pkg.name === "9router" ? 0 : 1);
  ' "$candidate/package.json" >/dev/null 2>&1
}

find_9router_path() {
  if [ -n "${NINEROUTER_HOME:-}" ] && is_9router_path "$NINEROUTER_HOME"; then
    (cd "$NINEROUTER_HOME" && pwd -P)
    return
  fi

  if command -v npm >/dev/null 2>&1; then
    npm_root=$(npm root -g 2>/dev/null || true)
    if [ -n "$npm_root" ] && is_9router_path "$npm_root/9router"; then
      (cd "$npm_root/9router" && pwd -P)
      return
    fi
  fi

  command_path=$(command -v 9router 2>/dev/null || true)
  if [ -n "$command_path" ]; then
    resolved_command=$(node -e '
      const fs = require("fs");
      try { process.stdout.write(fs.realpathSync(process.argv[1])); } catch {}
    ' "$command_path")
    command_dir=$(dirname "$command_path")

    if [ -n "$resolved_command" ] && [ "$(basename "$resolved_command")" = "cli.js" ]; then
      resolved_dir=$(dirname "$resolved_command")
      if is_9router_path "$resolved_dir"; then
        (cd "$resolved_dir" && pwd -P)
        return
      fi
    fi
    if is_9router_path "$command_dir/../lib/node_modules/9router"; then
      (cd "$command_dir/../lib/node_modules/9router" && pwd -P)
      return
    fi
    if is_9router_path "$command_dir/node_modules/9router"; then
      (cd "$command_dir/node_modules/9router" && pwd -P)
      return
    fi
  fi

  for candidate in \
    "/usr/local/lib/node_modules/9router" \
    "/usr/lib/node_modules/9router" \
    "$HOME/.npm-global/lib/node_modules/9router" \
    "$HOME/.local/share/9router"
  do
    if is_9router_path "$candidate"; then
      (cd "$candidate" && pwd -P)
      return
    fi
  done

  return 1
}

command -v node >/dev/null 2>&1 ||
  die "Node.js was not found. Install Node.js 20.9 or newer first."
command -v curl >/dev/null 2>&1 ||
  die "curl is required."
command -v unzip >/dev/null 2>&1 ||
  die "unzip is required."

node_supported=$(node -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  process.exit(major > 20 || (major === 20 && minor >= 9) ? 0 : 1);
' && printf yes || printf no)
[ "$node_supported" = "yes" ] ||
  die "9Router requires Node.js 20.9 or newer."

case "$REPOSITORY" in
  */*) ;;
  *) die "Invalid NINEROUTER_REPO: $REPOSITORY" ;;
esac

INSTALL_MODE="update"
BIN_DIR=""
if TARGET=$(find_9router_path); then
  INSTALL_MODE="update"
  if ! command -v 9router >/dev/null 2>&1; then
    if command -v npm >/dev/null 2>&1; then
      npm_prefix=$(npm prefix -g 2>/dev/null || true)
      if [ -n "$npm_prefix" ]; then
        BIN_DIR="$npm_prefix/bin"
      fi
    fi
    [ -n "$BIN_DIR" ] || BIN_DIR="$HOME/.local/bin"
  fi
else
  INSTALL_MODE="fresh"
  if [ -n "${NINEROUTER_HOME:-}" ]; then
    TARGET=$NINEROUTER_HOME
    if command -v npm >/dev/null 2>&1; then
      npm_prefix=$(npm prefix -g 2>/dev/null || true)
      if [ -n "$npm_prefix" ] && { [ -w "$(existing_parent_dir "$npm_prefix/bin")" ] || command -v sudo >/dev/null 2>&1; }; then
        BIN_DIR="$npm_prefix/bin"
      fi
    fi
    [ -n "$BIN_DIR" ] || BIN_DIR="$HOME/.local/bin"
  else
    npm_root=""
    npm_prefix=""
    if command -v npm >/dev/null 2>&1; then
      npm_root=$(npm root -g 2>/dev/null || true)
      npm_prefix=$(npm prefix -g 2>/dev/null || true)
    fi
    if [ -n "$npm_root" ] && [ -n "$npm_prefix" ] && {
      { [ -w "$(existing_parent_dir "$npm_root")" ] && [ -w "$(existing_parent_dir "$npm_prefix/bin")" ]; } ||
      command -v sudo >/dev/null 2>&1
    }; then
      TARGET="$npm_root/9router"
      BIN_DIR="$npm_prefix/bin"
    else
      TARGET="$HOME/.local/share/9router"
      BIN_DIR="$HOME/.local/bin"
    fi
  fi
fi

case "$TARGET" in
  ""|"/"|"/usr"|"/usr/local"|"$HOME"|"$HOME/.local"|"$HOME/.local/share")
    die "Refusing to use unsafe target path: $TARGET"
    ;;
esac

SUDO=""
TARGET_PARENT=$(existing_parent_dir "$TARGET")
NEED_SUDO=0
if [ "$INSTALL_MODE" = "update" ] && { [ ! -w "$TARGET" ] || [ ! -w "$(dirname "$TARGET")" ]; }; then
  NEED_SUDO=1
elif [ "$INSTALL_MODE" = "fresh" ] && [ ! -w "$TARGET_PARENT" ]; then
  NEED_SUDO=1
fi
if [ -n "$BIN_DIR" ] && [ ! -w "$(existing_parent_dir "$BIN_DIR")" ]; then
  NEED_SUDO=1
fi
if [ "$NEED_SUDO" -eq 1 ]; then
  command -v sudo >/dev/null 2>&1 ||
    die "The target path is not writable and sudo is unavailable: $TARGET"
  SUDO="sudo"
fi

if [ "$INSTALL_MODE" = "fresh" ]; then
  step "Mode: Fresh standalone install ($TARGET)"
else
  step "Mode: Overwrite existing installation ($TARGET)"
fi
step "Checking latest release from $REPOSITORY"

RELEASE_JSON=$(curl -fsSL \
  -H "Accept: application/vnd.github+json" \
  -H "User-Agent: 9router-one-click-installer" \
  "https://api.github.com/repos/$REPOSITORY/releases/latest")

ASSET_INFO=$(printf '%s' "$RELEASE_JSON" | node -e '
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", chunk => input += chunk);
  process.stdin.on("end", () => {
    const release = JSON.parse(input);
    const asset = (release.assets || []).find(item =>
      /^9router_[0-9].*\.zip$/.test(item.name)
    );
    if (!asset) process.exit(1);
    process.stdout.write(`${asset.name}\n${asset.browser_download_url}`);
  });
') || die "The latest release does not contain a 9router_<version>.zip asset."

ASSET_NAME=$(printf '%s\n' "$ASSET_INFO" | sed -n '1p')
ASSET_URL=$(printf '%s\n' "$ASSET_INFO" | sed -n '2p')

TEMP_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/9router-update.XXXXXX")
ARCHIVE="$TEMP_ROOT/$ASSET_NAME"
PAYLOAD="$TEMP_ROOT/payload"
BACKUP="$TEMP_ROOT/backup"
mkdir -p "$PAYLOAD" "$BACKUP"
cleanup() {
  $SUDO rm -rf "$TEMP_ROOT"
}
trap cleanup EXIT HUP INT TERM

step "Downloading $ASSET_NAME"
curl -fL \
  -H "Accept: application/octet-stream" \
  -H "User-Agent: 9router-one-click-installer" \
  "$ASSET_URL" \
  -o "$ARCHIVE"

step "Validating downloaded package"
unzip_status=0
unzip -q "$ARCHIVE" -d "$PAYLOAD" || unzip_status=$?
if [ "$unzip_status" -gt 1 ]; then
  die "Failed to extract downloaded ZIP (unzip exit code $unzip_status)."
fi
is_9router_path "$PAYLOAD" ||
  die "Downloaded ZIP is invalid: cli.js and package.json must be at the archive root."
[ -d "$PAYLOAD/node_modules" ] ||
  die "Downloaded ZIP is not portable: node_modules is missing."
[ -f "$PAYLOAD/app/server.js" ] ||
  die "Downloaded ZIP is incomplete: app/server.js is missing."
if [ -f "$PAYLOAD/cli.js" ]; then
  tr -d '\r' < "$PAYLOAD/cli.js" > "$PAYLOAD/cli.js.tmp" &&
    mv "$PAYLOAD/cli.js.tmp" "$PAYLOAD/cli.js"
fi

NEW_VERSION=$(node -e '
  const pkg = require(process.argv[1]);
  process.stdout.write(pkg.version);
' "$PAYLOAD/package.json")
step "Installing 9Router $NEW_VERSION"

if [ "$INSTALL_MODE" = "update" ]; then
  DATA_HOME="${DATA_DIR:-$HOME/.9router}"
  if [ -f "$DATA_HOME/launcher.pid" ]; then
    RECORDED_PIDS=$(node -e '
      const fs = require("fs");
      const path = require("path");
      try {
        const rec = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        const expected = typeof rec.exe === "string" ? rec.exe.trim().toLowerCase() : "";
        const pids = [...new Set([rec.serverPid, rec.cliPid].filter((p) => Number.isSafeInteger(p) && p > 0))];
        const matched = pids.filter((p) => {
          try { process.kill(p, 0); } catch (e) { if (!e || e.code !== "EPERM") return false; }
          if (!expected) return true;
          try {
            const exePath = `/proc/${p}/exe`;
            if (!fs.existsSync(exePath)) return true;
            return path.basename(fs.readlinkSync(exePath)).toLowerCase() === expected;
          } catch {
            return true;
          }
        });
        if (matched.length) process.stdout.write(matched.join("\n"));
      } catch {}
    ' "$DATA_HOME/launcher.pid" 2>/dev/null || true)
    for pid in $RECORDED_PIDS; do
      printf 'Stopping running 9Router process %s...\n' "$pid"
      $SUDO kill "$pid" 2>/dev/null || true
    done
  fi

  ps -eo pid=,args= 2>/dev/null |
    while read -r pid command_line; do
      case "$command_line" in
        *"$TARGET/cli.js"*|*"$TARGET/app/custom-server.js"*|*"$TARGET/app/server.js"*)
          printf 'Stopping running 9Router process %s...\n' "$pid"
          $SUDO kill "$pid" 2>/dev/null || true
          ;;
      esac
    done

  $SUDO cp -a "$TARGET/." "$BACKUP/"

  if $SUDO rm -rf "$TARGET" &&
     $SUDO mkdir -p "$TARGET" &&
     $SUDO cp -a "$PAYLOAD/." "$TARGET/" &&
     $SUDO chmod +x "$TARGET/cli.js" &&
     node "$TARGET/cli.js" --version >/dev/null
  then
    if [ -n "$BIN_DIR" ]; then
      $SUDO mkdir -p "$BIN_DIR"
      $SUDO ln -sf "$TARGET/cli.js" "$BIN_DIR/9router"
    fi
    printf '\n\033[32m9Router %s installed successfully.\033[0m\n' "$NEW_VERSION"
    printf 'Location: %s\n' "$TARGET"
  else
    printf '\033[33mUpdate failed; restoring the previous installation...\033[0m\n' >&2
    $SUDO rm -rf "$TARGET"
    $SUDO mkdir -p "$TARGET"
    $SUDO cp -a "$BACKUP/." "$TARGET/"
    $SUDO chmod +x "$TARGET/cli.js" 2>/dev/null || true
    die "The previous installation was restored."
  fi
else
  if $SUDO mkdir -p "$TARGET" "$BIN_DIR" &&
     $SUDO cp -a "$PAYLOAD/." "$TARGET/" &&
     $SUDO chmod +x "$TARGET/cli.js" &&
     $SUDO ln -sf "$TARGET/cli.js" "$BIN_DIR/9router" &&
     node "$TARGET/cli.js" --version >/dev/null
  then
    printf '\n\033[32m9Router %s installed successfully.\033[0m\n' "$NEW_VERSION"
    printf 'Location: %s\n' "$TARGET"
    case ":${PATH:-}:" in
      *":$BIN_DIR:"*)
        printf "Run '9router' to start.\n"
        ;;
      *)
        printf '\033[33mAdd %s to your PATH, then run \0479router\047:\033[0m\n' "$BIN_DIR"
        printf '  export PATH="%s:$PATH"\n' "$BIN_DIR"
        ;;
    esac
  else
    $SUDO rm -rf "$TARGET"
    die "Fresh installation failed."
  fi
fi
