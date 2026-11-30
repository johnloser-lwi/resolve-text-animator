#!/bin/bash
# Installs TextAnimator.ofx.bundle into /Library/OFX/Plugins -- the macOS
# counterpart of install.ps1.
#
#   ./install.sh            install the last build
#   ./install.sh --build    build first
#   ./install.sh --force    quit DaVinci Resolve first instead of just warning
#   ./install.sh --panel    install only the Text Animator Layout panel
#
# Resolve scans for OFX plugins only at launch, so it must be restarted after
# installing. Writing to /Library needs administrator rights; sudo asks for
# your password when it does.
set -euo pipefail

DEST="/Library/OFX/Plugins"
BUILD=0
FORCE=0
PANEL_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --build) BUILD=1 ;;
    --force) FORCE=1 ;;
    --panel) PANEL_ONLY=1 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

repo="$(cd "$(dirname "$0")" && pwd)"
bundle="$repo/build/bundle/TextAnimator.ofx.bundle"
payload="$bundle/Contents/MacOS/TextAnimator.ofx"

step() { printf '\033[36m==> %s\033[0m\n' "$*"; }
ok()   { printf '\033[32m    %s\033[0m\n' "$*"; }
die()  { printf '\n\033[31mINSTALL FAILED\n%s\033[0m\n' "$*" >&2; exit 1; }

install_panel() {
  # The layout panel: a Workflow Integration (Resolve Studio), listed under
  # Workspace > Workflow Integrations. Its bridge to Resolve, WorkflowIntegration.node,
  # is Blackmagic's and is copied from Resolve's own developer examples.
  wfroot="/Library/Application Support/Blackmagic Design/DaVinci Resolve"
  wfdest="$wfroot/Workflow Integration Plugins/Text Animator Layout"
  wfnode="$wfroot/Developer/Workflow Integrations/Examples/SamplePlugin/WorkflowIntegration.node"
  step "Installing the Text Animator Layout panel"
  if [ ! -f "$wfnode" ]; then
    printf '\033[33m    Skipped: %s is missing (it comes with DaVinci Resolve Studio).\033[0m\n' "$wfnode"
  else
    WSUDO=""
    wfparent="$(dirname "$wfdest")"
    if [ -e "$wfparent" ]; then [ -w "$wfparent" ] || WSUDO="sudo"; else [ -w "$wfroot" ] || WSUDO="sudo"; fi
    $WSUDO mkdir -p "$wfdest"
    # Replace the panel's files, keeping nothing stale; its data lives elsewhere.
    for f in "$wfdest"/*; do [ -e "$f" ] && $WSUDO rm -rf "$f"; done
    $WSUDO ditto "$repo/workflow" "$wfdest"
    $WSUDO cp "$wfnode" "$wfdest/WorkflowIntegration.node"
    ok "Installed: $wfdest"
  fi
}

# --panel: the layout panel alone (no administrator rights, Resolve can stay
# open: it reads the panel's files when the panel is opened). build.sh runs
# this after every build.
if [ "$PANEL_ONLY" = 1 ]; then install_panel; exit 0; fi

# Built as you, never under sudo: a root-owned build/ makes every later build fail.
if [ "$BUILD" = 1 ]; then
  step "Building..."
  "$repo/build.sh"
fi

step "Checking bundle..."
[ -d "$bundle" ] || die "Bundle not found at:
  $bundle
Run ./build.sh first, or re-run this with --build."
[ -f "$payload" ] || die "Bundle is malformed - missing Contents/MacOS/TextAnimator.ofx"
[ -f "$bundle/Contents/Info.plist" ] || die "Bundle is malformed - missing Contents/Info.plist"
ok "Found $(( $(stat -f %z "$payload") / 1024 )) KB plugin binary ($(lipo -archs "$payload"))."

# Resolve's process is "Resolve"; the app is "DaVinci Resolve".
if pgrep -x Resolve >/dev/null 2>&1; then
  if [ "$FORCE" = 1 ]; then
    step "Quitting DaVinci Resolve..."
    osascript -e 'quit app "DaVinci Resolve"' >/dev/null 2>&1 || true
    for _ in $(seq 1 30); do
      pgrep -x Resolve >/dev/null 2>&1 || break
      sleep 1
    done
    pgrep -x Resolve >/dev/null 2>&1 && die "Resolve did not quit within 30s. Quit it manually and re-run."
    ok "Quit."
  else
    printf '\033[33mWARNING: DaVinci Resolve is running. It only loads plugins at launch, so restart it after this.\033[0m\n'
  fi
fi

# Probe rather than assume: a writable folder needs no password prompt.
SUDO=""
if [ -e "$DEST" ]; then writable="$DEST"; else writable="$(dirname "$DEST")"; fi
if [ ! -w "$writable" ]; then
  SUDO="sudo"
  step "Administrator rights required for $DEST"
fi

step "Installing to $DEST"
target="$DEST/TextAnimator.ofx.bundle"
$SUDO mkdir -p "$DEST"
if [ -e "$target" ]; then
  ok "Replacing existing installation."
  $SUDO rm -rf "$target"
fi
# ditto, not cp: it keeps the bundle's code signature and extended attributes intact.
$SUDO ditto "$bundle" "$target"
# A bundle that arrived by download carries a quarantine flag, and macOS then
# refuses to let Resolve load it without saying why.
$SUDO xattr -dr com.apple.quarantine "$target" 2>/dev/null || true

installed="$target/Contents/MacOS/TextAnimator.ofx"
[ -f "$installed" ] || die "Copy appeared to succeed but $installed is missing."
[ "$(shasum -a 256 < "$payload")" = "$(shasum -a 256 < "$installed")" ] \
  || die "Installed binary does not match the built binary."
codesign --verify "$target" >/dev/null 2>&1 || die "The installed bundle fails codesign --verify."

ok "Verified: $installed"

# The Fusion title: Text Animator wrapped as "Text Animator Title" (fusion/,
# made by tools/make_title_macro.py). Into this user's own Fusion Titles, so
# no administrator rights; Resolve lists it under Effects > Titles.
titles="$HOME/Library/Application Support/Blackmagic Design/DaVinci Resolve/Fusion/Templates/Edit/Titles"
step "Installing the Text Animator Title to Fusion Titles"
mkdir -p "$titles"
cp "$repo/fusion/Text Animator Title.setting" "$titles/" || die "Could not copy the title to $titles"
ok "Installed: $titles/Text Animator Title.setting"

install_panel
echo
printf '\033[32mInstalled successfully.\033[0m\n'
echo
echo "Next:"
echo "  1. Start DaVinci Resolve."
echo "  2. Put a Text+ on its own track over any clip."
echo "  3. Apply OpenFX > Filters > Text > 'Text Animator' to the Text+ clip."
echo "  4. Turn on 'Show Detection' first to confirm the words are found."
echo "  Or: Effects > Titles > Text Animator Title, a title that sets its own text."
echo "  Lay out several titles at once: Workspace > Workflow Integrations > Text Animator Layout."
