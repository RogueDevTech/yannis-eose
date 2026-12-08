#!/bin/zsh
# Stitches one video: title card, then (chapter card + recorded part) for each part, then end card.
# Usage: ./build.sh <video-number>   e.g. ./build.sh 01
# Output folder ~/Desktop/yannis-demo-videos/<No.> <Title>/ holding:
#   <No.> <Title> - Desktop.mp4   (1440x810, recorded in a desktop browser)
#   <No.> <Title> - Mobile.mp4    (1080x1920, recorded on the Android emulator; needs node record-mobile.mjs first)
#   <No.> <Title>.txt             (what the video is about, every on-screen step of both versions)
set -e
ID=$1
[[ -z $ID ]] && { echo "usage: ./build.sh <video-id>"; exit 1; }
D=${0:A:h}
O=${DEMO_OUT:-$D/out}/$ID
S=$O/segments
NAME="$ID $(cd $D && node -e "import('./videos/$ID.mjs').then(m=>console.log(m.default.title))")"
FOLDER=${DEMO_VIDEOS_DIR:-$HOME/Desktop/yannis-demo-videos}/$NAME
mkdir -p "$FOLDER"
FINAL="$FOLDER/$NAME - Desktop.mp4"
rm -f "$FOLDER/$NAME.mp4"
rm -rf $S && mkdir -p $S
ENC=(-c:v libx264 -preset slow -crf 22 -pix_fmt yuv420p -r 30 -an)
py() { python3 -c "import json;print(json.load(open('$1'))['$2'])"; }

card() { # png seconds out
  ffmpeg -v error -y -loop 1 -t $2 -i $1 -vf "fade=t=in:st=0:d=0.5,fade=t=out:st=$(($2-0.5)):d=0.5,format=yuv420p" $ENC $3
}

cs() { (cd $D && node voice-cli.mjs card $ID desktop $1 $2) } # card length that fits its spoken line
card $O/card-title.png $(cs title 3) $S/00.mp4
i=1
while [[ -f $O/card-part$i.png ]]; do
  meta=$O/part$i.json
  [[ -f $meta ]] || { echo "part $i not recorded: run node record.mjs $ID $i"; exit 1; }
  (cd $D && node build-tabs.mjs $ID $i) # parts with tabs: cut between people + tab bar
  [[ -f $O/part$i.tabbed.json ]] && meta=$O/part$i.tabbed.json
  file=$(py $meta file); start=$(py $meta start); end=$(py $meta end); mobile=$(py $meta mobile)
  dur=$(python3 -c "print(round($end-$start-0.2,2))")
  fo=$(python3 -c "print(round($dur-0.4,2))")
  if [[ $mobile == True ]]; then
    vf="scale=-2:770,pad=1440:810:(ow-iw)/2:20:color=#0a1f3d"
  else
    vf="scale=1440:810"
  fi
  card $O/card-part$i.png $(cs $i 5) $S/$(printf %02d $i)a.mp4
  ffmpeg -v error -y -ss $start -i $file -t $dur -vf "$vf,fade=t=in:st=0:d=0.4,fade=t=out:st=$fo:d=0.4" $ENC $S/$(printf %02d $i)b.mp4
  i=$((i+1))
done
card $O/card-end.png $(cs end 4) $S/99.mp4

ls $S/*.mp4 | sed "s/^/file '/; s/$/'/" > $S/list.txt
ffmpeg -v error -y -f concat -safe 0 -i $S/list.txt -c copy -movflags +faststart "$FINAL"
(cd $D && node voice-cli.mjs mix $ID desktop "$FINAL")
DUR=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$FINAL")
MDUR=
if [[ -f $O/m-part1.json ]]; then
  (cd $D && node build-mobile.mjs $ID "$FOLDER/$NAME - Mobile.mp4")
  MDUR=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$FOLDER/$NAME - Mobile.mp4")
fi
(cd $D && node doc.mjs $ID "$FOLDER/$NAME.txt" $DUR $MDUR)
echo "built: $FOLDER"
