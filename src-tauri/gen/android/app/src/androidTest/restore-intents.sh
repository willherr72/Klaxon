#!/system/bin/sh
# Run with a freshly installed debuggable target on a disposable, offline AVD:
# adb -P <server-port> -s <serial> shell -T sh -s < restore-intents.sh
# The shell is the external sender. MediaStore serves the content across UIDs.
set -eu

fail() { echo "FAIL: $*" >&2; exit 1; }
pkg=com.klaxon.app
inbox=restore-inbox.klaxonbak
pending=restore-inbox.tmp
app() { run-as "$pkg" "$@"; }
[ "$(getprop ro.boot.qemu)" = 1 ] || fail "requires an emulator"
[ "$(settings get global airplane_mode_on)" = 1 ] || fail "requires airplane mode"
dumpsys connectivity | grep -E 'Active default network: (none|null)' >/dev/null || fail "requires offline emulator"
app test ! -e "$inbox" && app test ! -e "$pending" || fail "requires an empty restore inbox"

work=$(mktemp -d /data/local/tmp/klaxon-restore.XXXXXXXX)
name=${work##*/}.klaxonbak
collection=content://media/external_primary/downloads
where="_display_name='$name'"
cleanup() {
  content delete --uri "$collection" --where "$where"
  app rm -f "$inbox" "$pending"
  rm -f "$work/source" "$work/received"
  rmdir "$work"
}
trap cleanup EXIT
content insert --uri "$collection" --bind "_display_name:s:$name" \
  --bind mime_type:s:application/octet-stream
id=$(content query --uri "$collection" --projection _id --where "$where" | sed -n 's/^Row: 0 _id=\([0-9]*\)$/\1/p')
[ -n "$id" ] || fail "could not create synthetic MediaStore row"
uri="$collection/$id"

deliver() {
  action=$1
  shift
  set -- -a "android.intent.action.$action" -t application/octet-stream -p "$pkg" \
    --grant-read-uri-permission "$@"
  target=$(cmd package resolve-activity --brief "$@" | tail -n 1)
  [ "$target" = "$pkg/.RestoreActivity" ] || fail "$action resolved to $target"
  # am start -W waits for the launch. This marker waits for the receiver's
  # finally block, including when a failed open leaves the inbox unchanged.
  app touch "$pending"
  result=$(am start -W "$@")
  echo "$result" | grep -qx 'Status: ok' || fail "$action launch: $result"
  retries=100
  while app test -e "$pending"; do
    [ "$retries" -gt 0 ] || fail "$action did not clean the scratch file"
    retries=$((retries - 1))
    sleep 0.1
  done
}

assert_bytes() {
  app cat "$inbox" > "$work/received"
  cmp "$work/source" "$work/received" || fail "inbox bytes differ"
  app test ! -e "$pending" || fail "scratch file still present"
}

printf 'VIEW\000fixture\377' > "$work/source"
content write --uri "$uri" < "$work/source"
deliver VIEW -d "$uri"
assert_bytes
echo "PASS VIEW resolved and delivered $(wc -c < "$work/source") bytes"

# A different payload spans several copy buffers and proves SEND replaced VIEW.
dd if=/dev/urandom of="$work/source" bs=8192 count=8 2>/dev/null
content write --uri "$uri" < "$work/source"
# am does not turn EXTRA_STREAM into ClipData. Supply data as the URI grant
# carrier; RestoreActivity reads EXTRA_STREAM for SEND.
deliver SEND -d "$uri" --eu android.intent.extra.STREAM "$uri"
assert_bytes
echo "PASS SEND resolved and delivered $(wc -c < "$work/source") bytes"

# Remove the backing row. Pass the missing URI only as EXTRA_STREAM so
# Android dispatches SEND without trying to grant access to a deleted row.
content delete --uri "$uri"
content query --uri "$uri" | grep -q 'No result found' || fail "source row still exists"
deliver SEND --eu android.intent.extra.STREAM "$uri"
assert_bytes
echo "PASS failed SEND cleared scratch and preserved $(wc -c < "$work/source") prior bytes"
