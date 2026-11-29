---
version: 1
slug: "web-app-page-tsx"
primary_target: "web/app/page.tsx"
related_targets: []
---

# CrossPOV website (web/)

Scope: the whole public website in `web/` (Next.js App Router): Overview (`/`), Matches, Streamers, Download, Privacy. Visitor mode: **Persuade** (download first), carried in a dashboard form the user asked for.

Audience and job: VALORANT players on Windows browsers deciding whether to install CrossPOV; they should understand "your clip + the streamer's POV of the same fight", trust it (never touches the game), and download. Secondary: try it with their own Riot ID.

Proof and content: real matches (live API via `/api/*` proxy to crosspov.com, sample data fallback labelled "Sample data"), Riot's own map/agent art from media.valorant-api.com, the app's screenshots, latest version from `/api/version`. No invented users, ratings or press.

Constraints: Windows desktop browsers first, responsive down to phones; Lucide for UI icons, Simple Icons for brand marks; no emoji glyph icons; Riot legal line on every page.

## Direction contract

THESIS: A premium VALORANT analytics site where the mechanism is the hero: your clip and the streamer's view of the same fight, shown side by side on real map art, with Download beside it. Refuses the category default of a centred headline over a row of feature cards.

OWN-WORLD: Deep obsidian #09090B with faint ambient radial light in the top corners; visionOS frosted glass (zinc-900/60, backdrop-blur-2xl, 1px white/8 edge, specular top highlight); tactile rounded-2xl cards that lift on hover; Plus Jakarta Sans display tight at -0.02em, Inter for UI; colour only from real art and state (win green, loss red, Twitch purple for live).

STORY: Visitor sees what CrossPOV does in one viewport, believes it from a real match pairing, downloads; or looks up their own Riot ID and sees which streamers were live.

FIRST VIEWPORT: Left frosted sidebar (brand, nav, Download pill). Main: headline and one-line lead with Download for Windows (primary, working) and version; to the right a large glass "fight card": map splash art, score, round, YOU and THEM frames split by a seam, Twitch badge. Stats strip below.

FORM: pinned by the user. seed: none (pinned) — "Apple's attention to detail. visionOS-inspired glass and depth. Linear's clean information hierarchy. Vercel's minimal, sophisticated aesthetic. Premium gaming visuals with recognizable VALORANT artwork." with "Frosted Navigation: Style the left website navigation sidebar…", "components/StatsOverview.tsx — Summary statistics."

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
