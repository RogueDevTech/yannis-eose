#!/usr/bin/env bash
# Upload every finished demo video (mp4) into the shared Google Drive folder and
# record each file's Drive id in out/drive-ids.json (read by the Tutorials catalog).
#
# Run it yourself after `gcloud auth login --enable-gdrive-access`:
#   bash scripts/demo-videos/upload-drive.sh [FOLDER_ID]
#
# Safe to re-run: a file already in the folder with the same name is not uploaded
# again (its id is reused). Uploaded files take the folder's sharing settings.
set -euo pipefail

FOLDER="${1:-12OIXoC8p49c3ZqYa1Rag1aEIJK0cv11t}"
SRC="${SRC:-$HOME/Desktop/yannis-demo-videos}"
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$HERE/out/drive-ids.json"
mkdir -p "$HERE/out"

TOKEN="$(gcloud auth print-access-token)"
API="https://www.googleapis.com/drive/v3"

# Stop early if this account cannot add files to the folder (view-only share).
who="$(gcloud config get-value account 2>/dev/null || true)"
info="$(curl -s -H "Authorization: Bearer $TOKEN" \
  "$API/files/$FOLDER?fields=name,owners(emailAddress),capabilities(canAddChildren,canEdit)&supportsAllDrives=true")"
can="$(python3 -c 'import sys,json; d=json.loads(sys.argv[1]); print(d.get("capabilities",{}).get("canAddChildren", False))' "$info" 2>/dev/null || echo False)"
if [ "$can" != "True" ]; then
  echo "Folder: $(python3 -c 'import sys,json; d=json.loads(sys.argv[1]); print(d.get("name","?"), "| owner:", ", ".join(o.get("emailAddress","?") for o in d.get("owners",[])) or "not shown (shared drive or no access)")' "$info" 2>/dev/null || echo "$info")"
  echo "The signed-in Google account ($who) cannot add files to this Drive folder."
  echo "Share the folder with $who as Editor, or sign in with the folder owner:"
  echo "  gcloud auth login --enable-gdrive-access"
  exit 1
fi
echo "Uploading as $who"

# Names already in the folder -> id
existing="$(mktemp)"
page=""
: > "$existing"
while :; do
  resp="$(curl -sf -H "Authorization: Bearer $TOKEN" -G "$API/files" \
    --data-urlencode "q='$FOLDER' in parents and trashed=false" \
    --data-urlencode "fields=nextPageToken,files(id,name)" \
    --data-urlencode "pageSize=1000" \
    --data-urlencode "supportsAllDrives=true" --data-urlencode "includeItemsFromAllDrives=true" \
    ${page:+--data-urlencode "pageToken=$page"})" || { echo "Cannot read the Drive folder $FOLDER (signed in with drive access, and allowed to edit it?)"; exit 1; }
  python3 -c 'import sys,json; [print(f["name"]+"\t"+f["id"]) for f in json.load(sys.stdin)["files"]]' <<<"$resp" >> "$existing"
  page="$(python3 -c 'import sys,json; print(json.load(sys.stdin).get("nextPageToken",""))' <<<"$resp")"
  [ -z "$page" ] && break
done
echo "Already in the folder: $(wc -l < "$existing" | tr -d ' ') files"

results="$(mktemp)"
n=0; up=0
while IFS= read -r -d '' f; do
  name="$(basename "$f")"
  n=$((n + 1))
  id="$(awk -F'\t' -v n="$name" '$1==n {print $2; exit}' "$existing")"
  if [ -z "$id" ]; then
    meta="$(python3 -c 'import json,sys; print(json.dumps({"name": sys.argv[1], "parents": [sys.argv[2]]}))' "$name" "$FOLDER")"
    # Resumable upload: 1) send the metadata, get an upload URL; 2) PUT the file there.
    # (curl -F sends multipart/form-data, which Drive's multipart upload rejects.)
    hdrs="$(mktemp)"
    errf="$(mktemp)"
    code="$(curl -s -o "$errf" -D "$hdrs" -w '%{http_code}' -X POST \
      -H "Authorization: Bearer $TOKEN" \
      -H "Content-Type: application/json; charset=UTF-8" \
      -H "X-Upload-Content-Type: video/mp4" \
      --data "$meta" \
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true")"
    loc="$(awk 'tolower($1)=="location:" {print $2}' "$hdrs" | tr -d '\r')"
    rm -f "$hdrs"
    if [ "$code" != "200" ] || [ -z "$loc" ]; then
      echo "FAILED (start, HTTP $code): $name"; echo "  Google said: $(head -c 300 "$errf")"; rm -f "$errf"; continue
    fi
    body="$(curl -s -X PUT -H "Content-Type: video/mp4" --data-binary "@$f" "$loc")"
    id="$(python3 -c 'import sys,json; print(json.loads(sys.argv[1]).get("id",""))' "$body" 2>/dev/null || true)"
    if [ -z "$id" ]; then
      echo "FAILED (upload): $name"; echo "  Google said: ${body:0:300}"; continue
    fi
    up=$((up + 1))
    echo "[$n] uploaded  $name"
  else
    echo "[$n] exists    $name"
  fi
  secs="$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$f" 2>/dev/null || echo 0)"
  printf '%s\t%s\t%s\n' "$name" "$id" "$secs" >> "$results"
done < <(find "$SRC" -name '*.mp4' -print0 | sort -z)

python3 - "$results" "$OUT" <<'EOF'
import sys, json, re
rows = {}
for line in open(sys.argv[1]):
    name, fid, secs = line.rstrip('\n').split('\t')
    m = re.match(r'^(\d{2}) .* - (Desktop|Mobile)\.mp4$', name)
    if not m:
        continue
    rows.setdefault(m.group(1), {})[m.group(2).lower()] = {
        'driveFileId': fid, 'seconds': round(float(secs or 0)), 'name': name}
json.dump(rows, open(sys.argv[2], 'w'), indent=2, sort_keys=True)
print(f"Wrote {sys.argv[2]}: {len(rows)} videos")
EOF
echo "Done: $n files, $up uploaded."
