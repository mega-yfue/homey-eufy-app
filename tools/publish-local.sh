#!/usr/bin/env bash
# Publish to the Homey App Store from this machine, running the same steps as
# .github/workflows/homey-app-publish.yml, against the SDK checked out beside the app (../eufy-sdk) —
# whatever branch is checked out there, e.g. homey-app.
#
#   tools/publish-local.sh                 interactive: the Homey CLI asks for the version bump + changelog
#   tools/publish-local.sh --headless      publish the version already in app.json (as the workflow does)
#   tools/publish-local.sh --dry-run       build + every check, stop before publishing
#
# Other flags:
#   --allow-dirty   publish even when ../eufy-sdk has uncommitted changes
#   --skip-verify   skip `npm run verify` (typecheck, generator checks, tests, validate)
#   --no-strip      don't fail when llvm-strip is missing (ships the binaries unstripped)
#
# Auth: `homey login` once, or export HOMEY_PAT (required with --headless).
# Needs: Node from .nvmrc, git, and llvm-strip (apt install llvm / brew install llvm).
set -euo pipefail

HEADLESS=0 DRY_RUN=0 ALLOW_DIRTY=0 SKIP_VERIFY=0 STRIP=1
for arg in "$@"; do
  case "$arg" in
    --headless) HEADLESS=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --allow-dirty) ALLOW_DIRTY=1 ;;
    --skip-verify) SKIP_VERIFY=1 ;;
    --no-strip) STRIP=0 ;;
    -h | --help) sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done

APP_DIR=$(cd "$(dirname "$0")/.." && pwd)
SDK_DIR=$(cd "$APP_DIR/.." && pwd)/eufy-sdk
cd "$APP_DIR"

step() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
fail() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

step "Preflight"
[ -f "$SDK_DIR/package.json" ] || fail "no SDK at $SDK_DIR — clone mega-yfue/eufy-sdk beside the app"
# Homey bundles env.json into the published app, and it is what switches the event-image repro on.
[ ! -f env.json ] || fail "env.json is present and would ship with the app — delete it first"

want_node=$(tr -d '[:space:]v' < .nvmrc)
have_node=$(node -p 'process.versions.node')
[ "${have_node%%.*}" = "${want_node%%.*}" ] || fail "Node $have_node, but .nvmrc wants $want_node (nvm use)"

sdk_branch=$(git -C "$SDK_DIR" rev-parse --abbrev-ref HEAD)
sdk_commit=$(git -C "$SDK_DIR" rev-parse --short HEAD)
if [ -n "$(git -C "$SDK_DIR" status --porcelain)" ]; then
  [ "$ALLOW_DIRTY" = 1 ] || fail "$SDK_DIR has uncommitted changes (commit them, or pass --allow-dirty)"
  echo "warning: publishing with uncommitted SDK changes"
fi
echo "App:  $(node -p "require('./app.json').id") v$(node -p "require('./app.json').version") ($(git rev-parse --abbrev-ref HEAD) @ $(git rev-parse --short HEAD))"
echo "SDK:  $sdk_branch @ $sdk_commit"

if [ "$DRY_RUN" = 0 ] && [ "$HEADLESS" = 1 ] && [ -z "${HOMEY_PAT:-}" ]; then
  fail "--headless needs HOMEY_PAT exported"
fi

# npm 11.5.1, as the SDK's CI pins: a later 11.x skips the optional peer node-datachannel under `npm ci`.
step "Build the SDK"
(cd "$SDK_DIR" && npx -y npm@11.5.1 ci --no-audit --no-fund && npm run build)

# The named spec makes npm re-read the checkout instead of trusting the lockfile's recorded tree.
step "Install the app against the SDK"
rm -rf node_modules/@mega-yfue
npm install '@mega-yfue/eufy-sdk@file:../eufy-sdk' --no-audit --no-fund
npm run bundle:native

step "SDK is built into the app tree"
sdk=node_modules/@mega-yfue/eufy-sdk
[ ! -L "$sdk" ] || fail "$sdk is a symlink — install-links=true did not take effect"
[ -f "$sdk/dist/index.js" ] || fail "$sdk has no dist/ — the SDK was packed before it was built"
bundled=$(node -p "require('./$sdk/package.json').version")
source=$(node -p "require('$SDK_DIR/package.json').version")
[ "$bundled" = "$source" ] || fail "bundled SDK $bundled does not match the checkout's $source"
resolved=$(npm ls @mega-yfue/eufy-sdk --json \
  | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).dependencies["@mega-yfue/eufy-sdk"].version')
[ "$resolved" = "$bundled" ] || fail "npm resolved the SDK as $resolved but $bundled is installed — stale lockfile entry"
echo "Bundling @mega-yfue/eufy-sdk $bundled"

step "App dependency tree is self-contained"
npm ls --parseable --all --omit=dev > /dev/null

if [ "$SKIP_VERIFY" = 0 ]; then
  step "Verify (npm run verify)"
  npm run verify
else
  echo "warning: skipping npm run verify"
fi

step "Every WebRTC platform binary is bundled"
listing=$(npm ls --parseable --all --omit=dev)
for target in $(node -p "Object.keys(require('./node_modules/node-datachannel/package.json').optionalDependencies).filter((n) => n.startsWith('@node-datachannel/linux-')).join(' ')"); do
  [ -f "node_modules/$target/node_datachannel.node" ] || fail "$target binary missing"
  grep -q "$target\$" <<< "$listing" || fail "$target not in the npm ls listing"
  echo "ok $target"
done

step "Strip debug info from the WebRTC platform binaries"
if [ "$STRIP" = 1 ]; then
  npm run strip:native -- --require
else
  npm run strip:native
fi
# The addon keeps native threads alive after close(); without cleanup() + exit the probe never returns on macOS.
node -e "import('node-datachannel').then((m) => { new m.PeerConnection('probe', { iceServers: [] }).close(); m.cleanup(); process.exit(0); })"

if [ "$DRY_RUN" = 1 ]; then
  step "Dry run — everything checks out, not publishing"
  exit 0
fi

step "Publish"
if [ "$HEADLESS" = 1 ]; then
  HOMEY_HEADLESS=1 ./node_modules/.bin/homey app publish
else
  ./node_modules/.bin/homey app publish
fi

id=$(node -p "require('./app.json').id")
version=$(node -p "require('./app.json').version")
echo
echo "Published $id v$version with SDK $sdk_branch @ $sdk_commit"
echo "Manage it at https://tools.developer.homey.app/apps/app/$id"
echo "Note: package-lock.json now records this SDK build; commit any app.json/.homeychangelog.json bump."
