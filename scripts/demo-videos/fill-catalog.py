#!/usr/bin/env python3
"""Write the Drive file ids from out/drive-ids.json into the Tutorials catalog.

Usage: python3 scripts/demo-videos/fill-catalog.py [catalog.ts] [folder-url]
Safe to re-run: existing desktop/mobile lines are replaced.
"""
import json, re, sys, pathlib

here = pathlib.Path(__file__).resolve().parent
root = here.parents[1]
catalog = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else root / 'apps/web/app/features/tutorials/catalog.ts'
folder = sys.argv[2] if len(sys.argv) > 2 else 'https://drive.google.com/drive/folders/12OIXoC8p49c3ZqYa1Rag1aEIJK0cv11t'
ids = json.loads((here / 'out/drive-ids.json').read_text())

lines = catalog.read_text().split('\n')
out, filled = [], 0
for line in lines:
    if re.match(r"^    (desktop|mobile): \{ driveFileId: ", line):
        continue  # replaced below
    out.append(line)
    m = re.match(r"^    id: '(\d{2})',$", line)
    if m and m.group(1) in ids:
        v = ids[m.group(1)]
        for kind in ('desktop', 'mobile'):
            if kind in v:
                out.append(f"    {kind}: {{ driveFileId: '{v[kind]['driveFileId']}', seconds: {v[kind]['seconds']} }},")
        filled += 1
text = '\n'.join(out)
text = re.sub(r"export const TUTORIALS_DRIVE_FOLDER_URL: string \| null = [^;]+;",
              f"export const TUTORIALS_DRIVE_FOLDER_URL: string | null = '{folder}';", text)
catalog.write_text(text)
print(f'{catalog}: {filled} tutorials linked')
