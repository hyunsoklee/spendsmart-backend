#!/bin/bash
# Puts the committed version of the backend on the server.
# Run on the Mac:  ./deploy.sh
set -euo pipefail
cd "$(dirname "$0")"
if [ -n "$(git status --porcelain)" ]; then
  echo "Some changes are not committed yet. Commit them first."
  git status --short
  exit 1
fi
name="$(git rev-parse --short HEAD)"
echo "Sending $name to the server..."
git archive HEAD | ssh sprinkles "sprinkles-release $name"
