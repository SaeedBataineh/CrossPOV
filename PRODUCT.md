# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Website: Next.js (App Router), TypeScript, React, Tailwind CSS, Lucide React for interface icons, CSS transitions for motion (user's choice, 2026-11-29). Lives in `web/`, separate from the desktop app's Vite UI. Runs locally for now; deployment (it would replace the Cloudflare Worker's current site at crosspov.com) is undecided.

Desktop app (not this website): Tauri 2 + React + Vite in `src/` and `src-tauri/`.

## Users

VALORANT players on Windows PCs who want to keep their best plays, and who often play in lobbies with people streaming on Twitch. They visit the website to understand what CrossPOV does, decide whether to install it, and try it with their own Riot ID before downloading.

## Product Purpose

CrossPOV is a free Windows app: press F9 in any game to save the last moments as a clip. In VALORANT it also finds anyone in your match who was live on Twitch and downloads the same fights from their stream, so you see your play and the streamer's view of it side by side.

The website's job, in order: get the download (primary action), and let visitors explore a rich, live dashboard of what the app shows (matches, scores, agents, which streamers were live) using their own Riot ID or sample data.

## Positioning

Other clipping apps record only your screen. CrossPOV matches your clip with the streamer's POV of the same fight, automatically, from public Twitch VODs and match data, without touching the game.

## Operating Context

- Visitors arrive on Windows desktop browsers (Chrome, Edge, Firefox) at desktop resolutions; smaller windows and phones must still work.
- Riot ID lookup: `GET /api/latest-match?region=…&name=…&tag=…`, then `GET /api/match/<region>/<id>/streamers` for who was live (Cloudflare Worker in `server/src/index.ts`). `GET /api/version` gives the newest release. Downloads: `/download` (and GitHub Releases).
- When the API isn't reachable (local development, offline), the site falls back to the app's sample data (`src/lib/demoData.ts`).

## Capabilities and Constraints

- Hotkey clips (default F9) in any game; replay buffer 15–120 s; GPU encoding; per-app audio; microphone track.
- VALORANT: match data by Riot ID and region, lobby with teams/agents/K/D/A, automatic streamer clips (Twitch today; YouTube and Kick "soon").
- Windows 10 and 11 only. Free. Windows SmartScreen shows "Windows protected your PC" for new apps (More info → Run anyway).
- Never reads game memory, injects code or talks to the game client; it only records the screen.
- Your PC never contacts Riot or Twitch directly; the CrossPOV server does.

## Brand Commitments

- Name: CrossPOV. Logo: `public/favicon.svg` / `assets/logo.svg` (play button in a ring of three arcs: Twitch purple, YouTube red, Kick green).
- Voice: plain, short, concrete sentences; no hype. Existing headline: "Your play, and the streamer's view of it."
- Legal line required on every page: CrossPOV isn't endorsed by Riot Games… (full text in `src/site/Landing.tsx`), plus Twitch/YouTube/Kick trademark note.
- Icons are real published SVG icon sets (no emoji or Unicode glyphs as icons). Brand logos come from Simple Icons.
- Contact: contact@crosspov.com.

## Evidence on Hand

- App screenshots: `public/app-matches-1080.webp`, `-1600.webp`, `-2160.webp`.
- VALORANT map and agent art: Riot's own assets via `media.valorant-api.com` (UUID table in `src/components/ValorantArt.tsx`), allowed for fan projects under Riot's "Legal Jibber Jabber" policy.
- Sample matches, clips and streamers: `src/lib/demoData.ts`.
- No testimonials, user counts, press or ratings exist. Do not invent any.

## Product Principles

1. The download is the point; everything else earns trust for it.
2. Show the real thing: real matches, real map and agent art, the actual app, not illustrations of it.
3. Say what it does and doesn't do plainly, including what it never touches.
4. Respect the visitor's machine and privacy: fast pages, no tracking claims we can't back.

## Accessibility & Inclusion

Keyboard navigation, visible focus, semantic HTML, reduced-motion support, and readable contrast on the dark theme.
