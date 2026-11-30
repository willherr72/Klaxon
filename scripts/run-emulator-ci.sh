#!/usr/bin/env bash
set -euo pipefail

mapfile -t apks < <(find src-tauri/gen/android/app/build/outputs/apk -name '*-debug.apk' ! -path '*/androidTest/*')
mapfile -t tests < <(find src-tauri/gen/android/app/build/outputs/apk/androidTest -name '*-androidTest.apk')
[ "${#apks[@]}" -eq 1 ]
[ "${#tests[@]}" -eq 1 ]
arguments=(--serial emulator-5554 --apk "${apks[0]}" --test-apk "${tests[0]}"
  --peer src-tauri/target/debug/examples/android_sync_peer
  --pair-peer src-tauri/target/debug/examples/android_pair_peer --output emulator-results)
if [ "${1:-false}" = true ]; then
  arguments+=(--extended --previous-apk "$RUNNER_TEMP/klaxon-baseline.apk")
fi
if [ -n "${2:-}" ]; then
  arguments+=(--lifecycle-probe "$2")
fi
python3 scripts/android-emulator-test.py "${arguments[@]}"
cat emulator-results/results.json >> "$GITHUB_STEP_SUMMARY"

# Run last: the sync and pairing phases above need their host peer.
adb -s emulator-5554 shell cmd connectivity airplane-mode enable
adb -s emulator-5554 shell svc wifi disable
for ((attempt = 0; attempt < 30; attempt++)); do
  if adb -s emulator-5554 shell dumpsys connectivity | grep -E 'Active default network: (none|null)' > /dev/null; then
    break
  fi
  sleep 1
done
adb -s emulator-5554 shell -T sh -s < src-tauri/gen/android/app/src/androidTest/restore-intents.sh \
  | tee emulator-results/restore-intents.txt
cat emulator-results/restore-intents.txt >> "$GITHUB_STEP_SUMMARY"
