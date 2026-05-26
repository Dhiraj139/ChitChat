#!/usr/bin/env bash
# ChitChat — one-shot Cloudflare deployment.
#
#   Pre-req (you, once):
#     1. npx wrangler login       (browser OAuth → Cloudflare)
#     2. Edit ``.env.deploy.local`` if you want a different VAPID_SUBJECT
#
#   Then:
#     bash scripts/deploy.sh
#
# This script is idempotent — re-running it will:
#   - skip the D1 / R2 creation if they already exist
#   - re-apply pending migrations only
#   - overwrite the Cloudflare Worker secrets (same values from
#     .env.deploy.local)
#   - re-deploy the worker
#   - rebuild the frontend into dist/
#
# Manual final step: connect your GitHub repo to Cloudflare Pages and
# set ``VITE_PARTY_HOST`` to the URL the script prints at the end.

set -euo pipefail

# ── Resolve repo root so the script works from any cwd ────────────────
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT"

# ── Load secrets ──────────────────────────────────────────────────────
if [[ ! -f .env.deploy.local ]]; then
  echo "❌ Missing .env.deploy.local — re-run 'npm run vapid:generate' + create the file."
  exit 1
fi
# shellcheck disable=SC1091
set -a
. ./.env.deploy.local
set +a

for var in JWT_SECRET VAPID_PUBLIC_KEY VAPID_PRIVATE_KEY VAPID_SUBJECT; do
  if [[ -z "${!var:-}" ]]; then
    echo "❌ $var is empty in .env.deploy.local"
    exit 1
  fi
done

# ── Verify wrangler is authenticated ──────────────────────────────────
echo "▶ Checking wrangler auth…"
WRANGLER_WHOAMI=$(npx wrangler whoami 2>&1 || true)
if echo "$WRANGLER_WHOAMI" | grep -qi "not authenticated\|please run \`wrangler login\`"; then
  echo "❌ Wrangler is not logged in. Run this in a regular terminal:"
  echo
  echo "      npx wrangler login"
  echo
  echo "   It opens your browser → click Allow → then re-run 'npm run deploy'."
  exit 1
fi
if ! echo "$WRANGLER_WHOAMI" | grep -qi "logged in\|associated with the email"; then
  echo "❌ Couldn't verify wrangler auth. Output was:"
  echo "$WRANGLER_WHOAMI"
  exit 1
fi

# ── D1 database ───────────────────────────────────────────────────────
echo "▶ Ensuring D1 database 'chitchat-db' exists…"
D1_OUTPUT=$(npx wrangler d1 list 2>&1 || true)
if echo "$D1_OUTPUT" | grep -q "chitchat-db"; then
  echo "  · already exists"
else
  npx wrangler d1 create chitchat-db
fi

# Pull the database_id and inject it into wrangler.toml.
DB_ID=$(npx wrangler d1 list --json 2>/dev/null \
  | node -e "const rows=JSON.parse(require('fs').readFileSync(0,'utf8')); const row=rows.find(r=>r.name==='chitchat-db'); if(!row){console.error('chitchat-db not found');process.exit(1)} console.log(row.uuid)")
echo "  · database_id = $DB_ID"

node -e "
const fs=require('fs');
let s=fs.readFileSync('wrangler.toml','utf8');
s=s.replace(/(database_id\s*[:=]\s*[\"'])([^\"']+)([\"'])/g, '\$1$DB_ID\$3');
fs.writeFileSync('wrangler.toml',s);
console.log('  · wrote database_id into wrangler.toml');
"

# ── R2 bucket ─────────────────────────────────────────────────────────
echo "▶ Ensuring R2 bucket 'chitchat-attachments' exists…"
if npx wrangler r2 bucket list 2>&1 | grep -q "chitchat-attachments"; then
  echo "  · already exists"
else
  npx wrangler r2 bucket create chitchat-attachments
fi

# ── Migrations ────────────────────────────────────────────────────────
echo "▶ Applying D1 migrations (local + remote)…"
printf 'y\n' | npx wrangler d1 migrations apply chitchat-db --local || true
printf 'y\n' | npx wrangler d1 migrations apply chitchat-db --remote

# ── Worker secrets ────────────────────────────────────────────────────
echo "▶ Writing Worker secrets…"
push_secret() {
  local name="$1"
  local value="$2"
  printf '%s' "$value" | npx wrangler secret put "$name"
}
push_secret JWT_SECRET        "$JWT_SECRET"
push_secret VAPID_PUBLIC_KEY  "$VAPID_PUBLIC_KEY"
push_secret VAPID_PRIVATE_KEY "$VAPID_PRIVATE_KEY"
push_secret VAPID_SUBJECT     "$VAPID_SUBJECT"

# ── Deploy worker ─────────────────────────────────────────────────────
echo "▶ Deploying Cloudflare Worker…"
DEPLOY_LOG=$(mktemp)
npx wrangler deploy 2>&1 | tee "$DEPLOY_LOG"
DEPLOY_OUTPUT=$(cat "$DEPLOY_LOG")
rm -f "$DEPLOY_LOG"

# Pull the deployed URL from wrangler output. Wrangler prints lines like:
#   Deployed chitchat triggers (...)
#   https://chitchat.<account>.workers.dev
WORKER_URL=$(echo "$DEPLOY_OUTPUT" \
  | grep -oE 'https://[a-z0-9.-]+\.workers\.dev' \
  | head -1)
if [[ -z "$WORKER_URL" ]]; then
  echo "⚠️  Couldn't auto-detect the worker URL. Check the wrangler output above and set VITE_PARTY_HOST manually."
  WORKER_HOST="chitchat.example.workers.dev"
else
  WORKER_HOST="${WORKER_URL#https://}"
fi
echo "  · worker reachable at: $WORKER_HOST"

# ── Build frontend ────────────────────────────────────────────────────
echo "▶ Building frontend with VITE_PARTY_HOST=$WORKER_HOST…"
echo "VITE_PARTY_HOST=$WORKER_HOST" > .env.production
npm run build

# ── Done ──────────────────────────────────────────────────────────────
cat <<EOF

═══════════════════════════════════════════════════════════════════════
✅ Backend live.
   Worker:         https://$WORKER_HOST
   D1:             chitchat-db ($DB_ID)
   R2:             chitchat-attachments
   Frontend built: dist/

Next (one-time): connect this repo to Cloudflare Pages.
  1. Push your code to GitHub.
  2. Go to https://dash.cloudflare.com → Pages → Create a project
  3. Connect to your GitHub repo, then:
       • Framework preset: None
       • Build command:    npm run build
       • Build output:     dist
       • Environment vars: VITE_PARTY_HOST = $WORKER_HOST
  4. Cloudflare deploys it. The URL will be <project>.pages.dev.

After that, every push to main auto-deploys. Done.
═══════════════════════════════════════════════════════════════════════
EOF
