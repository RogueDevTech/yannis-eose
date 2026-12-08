#!/bin/zsh
# Re-record and rebuild several videos in one go (desktop + phone), e.g. after a voice change.
# Needs the demo stack (start-demo-stack.sh) and the emulator running.
# Usage: ./redo-all.sh 01 02 03       (add "m" after an id to redo only its phone version: 06m)
D=${0:A:h}
cd $D
for arg in "$@"; do
  id=${arg%m}
  echo "=== $id ($(date +%H:%M))"
  node cards.mjs $id >/dev/null || { echo "FAIL $id cards"; continue; }
  if [[ $arg != *m ]]; then
    node record.mjs $id 2>&1 | grep -E "recording|Error|locator|recorded" || true
    [[ ${pipestatus[1]} -eq 0 ]] || { echo "FAIL $id desktop"; continue; }
  fi
  node record-mobile.mjs $id 2>&1 | grep -E "recording|Error|locator|recorded" || true
  [[ ${pipestatus[1]} -eq 0 ]] || { echo "FAIL $id mobile"; continue; }
  ./build.sh $id 2>&1 | grep -E "voice added|built|rror" || true
  echo "DONE $id"
done
echo "=== all finished ($(date +%H:%M))"
