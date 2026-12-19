#!/usr/bin/env bash
set -euo pipefail
cp /input/PKGBUILD .
bsdtar -cf payload.tar -C /input usr
PAYLOAD_SHA256=$(sha256sum payload.tar | cut -d ' ' -f 1)
export PAYLOAD_SHA256
# This build only packages an existing ELF. Dependencies are for the target machine.
makepkg --nodeps --noconfirm
cp "klaxon-planner-$KLAXON_VERSION-1-x86_64.pkg.tar.zst" /output/
