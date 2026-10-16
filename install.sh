#!/usr/bin/env bash
# Installs Clueless from the latest GitHub release, or updates an existing install.
#
#   gh api repos/scmmishra/clueless/contents/install.sh -H "Accept: application/vnd.github.raw" | bash
#
# Set CLUELESS_INSTALL_DIR to install somewhere other than ~/.local/bin.
set -euo pipefail

REPO="scmmishra/clueless"
ASSET="clueless-darwin-arm64"
INSTALL_DIR="${CLUELESS_INSTALL_DIR:-$HOME/.local/bin}"
TARGET="$INSTALL_DIR/clueless"

fail() {
  echo "clueless install: $*" >&2
  exit 1
}

warn() {
  echo "clueless install: $*" >&2
}

[[ "$(uname -s)" == "Darwin" && "$(uname -m)" == "arm64" ]] || fail "Clueless runs on Apple Silicon Macs only."
command -v gh > /dev/null || fail "Install the GitHub CLI first: https://cli.github.com"
gh auth status --hostname github.com > /dev/null 2>&1 || fail "Log in to the GitHub CLI first: gh auth login"

tag="$(gh release view -R "$REPO" --json tagName --jq .tagName)" || fail "Could not read the latest release of $REPO. Check that you have access to the repository."

# Download into a temporary folder first, so a failed download leaves the installed binary in place.
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
gh release download "$tag" -R "$REPO" -p "$ASSET" -D "$tmp"
chmod +x "$tmp/$ASSET"
mkdir -p "$INSTALL_DIR"
mv -f "$tmp/$ASSET" "$TARGET"

echo "Installed Clueless $tag to $TARGET."

case ":$PATH:" in
  *":$INSTALL_DIR:"*) ;;
  *) warn "$INSTALL_DIR is not on your PATH. Add it to your shell profile to run clueless." ;;
esac
command -v git > /dev/null || warn "Clueless needs Git. Install it before you run a review."
command -v claude > /dev/null || warn "Clueless needs Claude Code. Install it, run claude once, and log in."
