#!/bin/bash
# Sets up the daily copy of the backups on this Mac, and makes the first one.
# Safe to run again. To stop it:  ./mac/install.sh remove
set -euo pipefail
cd "$(dirname "$0")"
name=com.sprinkles.copy-backups
plist="$HOME/Library/LaunchAgents/$name.plist"
to="$HOME/spendsmart/backups"
me="gui/$(id -u)"

launchctl bootout "$me/$name" 2> /dev/null || true
if [ "${1:-}" = remove ]; then
  rm -f "$plist"
  echo "The daily copy is off. The copies are still in $to."
  exit 0
fi

mkdir -p "$HOME/Library/LaunchAgents" "$to"
chmod 700 "$to"
# 10 in the morning, or when the Mac next wakes up; and after signing in.
cat > "$plist" <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$name</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$PWD/copy-backups.sh</string></array>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>10</integer><key>Minute</key><integer>0</integer></dict>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Background</string>
</dict></plist>
P

rm -f "$to/last-copy.txt"
on=no
for try in 1 2 3 4 5; do   # the old one may still be closing
  if launchctl bootstrap "$me" "$plist" 2> /dev/null; then on=yes; break; fi
  sleep 1
done
[ "$on" = yes ] || { echo "macOS did not accept the daily copy. Nothing is set up yet."; exit 1; }

echo "Copying..."
for second in $(seq 1 240); do
  [ -s "$to/last-copy.txt" ] && break
  sleep 1
done
[ -s "$to/last-copy.txt" ] || { echo "It is taking longer than expected. Look at $to in a few minutes."; exit 1; }
cat "$to/last-copy.txt"
echo "$(ls "$to" | grep -c '^sprinkles-.*\.dump$' || true) backups on this Mac, $(du -sh "$to" | cut -f1 | tr -d ' ')"
fdesetup status 2> /dev/null || true
grep -q '^OK' "$to/last-copy.txt"
osascript -e 'display notification "Backups are copied to this Mac every day." with title "Sprinkles"' 2> /dev/null || true
