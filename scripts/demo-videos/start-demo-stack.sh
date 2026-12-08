#!/bin/zsh
# Starts the API (:4444) and web (:4003) against the LOCAL yannis_demo database for recording.
# Stop your normal dev servers first (same ports). Ctrl+C stops both.
# Almost nothing external is called (uploads: see below): SMS, email, VoIP, Paystack, Slack and AI keys are blanked, and
# demo-env-preload.cjs makes these settings win over apps/api/.env (main.ts loads it with override)
# and connects to local Postgres without SSL.
set -e
HERE=${0:A:h}
R=$HERE/../..
export DATABASE_URL="postgres://$(whoami)@localhost:5432/yannis_demo" REDIS_URL="redis://127.0.0.1:6379/7"
export SENDGRID_API_KEY= TWILIO_ACCOUNT_SID= TWILIO_AUTH_TOKEN= TWILIO_API_KEY_SID= TWILIO_API_KEY_SECRET= TWILIO_TWIML_APP_SID= TWILIO_PHONE_NUMBER=
export AT_API_KEY= AT_USERNAME= PAYSTACK_SECRET_KEY= SLACK_BOT_TOKEN= SLACK_SIGNING_SECRET= VAPID_PRIVATE_KEY= ENABLE_AI_ASSISTANT=false
lsof -nP -iTCP:4444 -iTCP:4003 -sTCP:LISTEN >/dev/null && { echo "Ports 4444/4003 are in use: stop your dev servers first."; exit 1; }
[[ -f $R/apps/api/dist/main.js ]] || (cd $R/apps/api && npx nest build)
(cd $R/apps/api && node --max-old-space-size=4096 -r $HERE/demo-env-preload.cjs dist/main.js) &
API=$!
# Uploads (receipts in videos 38, 39) still go to the dev storage bucket from apps/web/.env, under
# their own demo-videos/ prefix so they never mix with dev files.
(cd $R/apps/web && API_URL=http://localhost:4444 ASSET_ENV_PREFIX=demo-videos npx remix vite:dev --port 4003) &
WEB=$!
trap "kill $API $WEB 2>/dev/null" INT TERM EXIT
until curl -sf -o /dev/null http://localhost:4444/health; do sleep 2; done
echo "Demo stack ready: http://localhost:4003  (closer.demo@yannis.demo / Demo2026!)"
wait
