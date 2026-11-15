# Project instructions — terminology (READ FIRST)

Two products. Never mix them up.

## "Mobile app" = the LIVE, PUBLIC GameDay app on Vercel
- URL: gameday-cfb.vercel.app (Vercel project `gameday-cfb`). This is what real users open on their phones.
- Source: `GameWall-Alpha/web/` (index.html = GameDay, `web/wall/` = the Wall tab and remote UI, `web/api/` = serverless endpoints).
- Changes here only reach users after a deploy. Linux: `tools/deploy-web.sh`, then `tools/deploy-web.sh production`. Windows: `Deploy GameDay (preview).bat`, then `Deploy GameDay (production).bat`. Both need the Vercel login on that computer (`npx vercel@latest login`).
- When the user says "the mobile app", "the app", "live app" or "web app", they mean THIS. A task about it is not finished until it is deployed to Vercel production and checked on the live URL.

## "Wall software" = the LOCAL software on the wall computer
- Current: `GameWallHost` (Electron, Linux and Windows). One tray app that draws the screens, runs the Day Planner and serves the local remote. Run it with `./gamewall.sh`. See `GameWallHost/README.md`.
- Legacy, Windows only: `GameWallDisplayHost` (WPF) + `GameWallControlServer`, run from `GameWall - Click to Run.bat`. Kept for reference; it does not run the Day Planner or sync shared settings.
- Not public. Only the owner's computer runs it. The phone reaches it through the Supabase `wall` function (pairing code).
- When the user says "wall software", "the wall", "local" or "the PC software", they mean THIS.

## How they connect
- The mobile app's Wall tab is the remote control for the wall software.
- One shared remote codebase: `GameWall-Alpha/GameWallControlServer/wwwroot` is the source of truth. `tools/sync-web.sh` copies it into `web/wall` (the mobile app). Always edit wwwroot, run the sync, then deploy `web/`.
- The Day Planner's editor lives in that shared code, so a change to it must be deployed to Vercel for the mobile app to get it (the wall software serves wwwroot directly, so it has it at once).
- The Day Planner itself RUNS in the wall software (`GameWallHost/src/planner.js`), never in a remote. Opening a remote must not change the wall.
- Shared settings (Day Planner, saved layouts, presets, pinned teams, custom games, subscriptions) are one set per wall, synced through the wall and the Supabase `wall_shared` table. Three places implement the merge rule and must stay in step: `GameWallHost/src/shared-store.js`, `wwwroot/app.js` (`applyShared`), and `supabase/functions/wall/index.ts` + the `wall_shared_merge` SQL function.
- A change to `supabase/functions/wall` or `supabase/migrations` only takes effect after it is deployed to the Supabase project.

## Rules for Claude
1. Always say which one you changed: "mobile app (Vercel)" or "wall software (local PC)". Never say "the app" alone.
2. Default target is the mobile app. Do not stop at the local copy.
3. Finishing = changed, tested, deployed to production, verified on gameday-cfb.vercel.app.
4. If a deploy cannot be run from the session, say so up front and give the exact one-step command, not a long explanation.
