#!/bin/bash
# Copies the server's database backups to this Mac. Runs once a day by itself
# (install.sh sets that up). Nothing on the server changes, and a copy already
# on the Mac is never deleted.
# If the newest copy is more than a week old, it says so in a notification.
umask 077
from="${FROM:-sprinkles:/var/backups/sprinkles/}"
to="${TO:-$HOME/spendsmart/backups}"
result="$to/last-copy.txt"
mkdir -p "$to"

copied=no
for try in 1 2 3; do
  if rsync -rt -e "ssh -o BatchMode=yes -o ConnectTimeout=20" \
       --include='sprinkles-*.dump' --exclude='*' "$from" "$to/" 2> "$to/.problem"; then
    copied=yes
    break
  fi
  [ "$try" -lt 3 ] && sleep "${WAIT:-60}"   # just woken up: the Wi-Fi may not be back yet
done

newest="$(ls "$to" | grep '^sprinkles-.*\.dump$' | sort | tail -n 1)"
if [ "$copied" = yes ]; then
  echo "OK $(date '+%b %-d, %-I:%M %p'). Newest: ${newest:-none}" > "$result"
else
  echo "FAILED $(date '+%b %-d, %-I:%M %p'). Newest: ${newest:-none}. $(tail -n 1 "$to/.problem")" > "$result"
fi
rm -f "$to/.problem"

# The files keep the time the server made them, so this also notices when the
# server itself has stopped making backups.
if [ -z "$(find "$to" -name 'sprinkles-*.dump' -mtime -8)" ]; then
  osascript -e 'display notification "No new backup for more than a week." with title "Sprinkles"' 2> /dev/null
fi
[ "$copied" = yes ]
