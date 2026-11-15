#!/usr/bin/env bash
# Deploys the mobile app (web/) to Vercel from Linux or macOS.
#   tools/deploy-web.sh             preview deployment (prints a preview URL)
#   tools/deploy-web.sh production  the LIVE site, gameday-cfb.vercel.app
# Needs the Vercel login once on this computer:  npx vercel@latest login
set -euo pipefail
cd "$(dirname "$0")/.."
target="${1:-preview}"

tools/sync-web.sh
cd web

# The app icons are not kept in git; fetch them from the live site if missing.
for f in icon-512.png icon-maskable-512.png badge-96.png; do
  [ -f "$f" ] || curl -fsS "https://gameday-cfb.vercel.app/$f" -o "$f"
done

if [ "$target" = "production" ]; then
  read -r -p "This updates the live GameDay app for everyone. Type YES to continue: " ok
  [ "$ok" = "YES" ] || { echo "Cancelled."; exit 0; }
  npx --yes vercel@latest deploy --prod
else
  npx --yes vercel@latest deploy
fi
