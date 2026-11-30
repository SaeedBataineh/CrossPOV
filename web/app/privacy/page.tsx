import type { Metadata } from "next";
import { PREVIEW } from "@/lib/preview";

const ABOUT = "What CrossPOV stores on your PC, what it sends to its server, and what it never does.";

export const metadata: Metadata = {
  title: "Privacy policy",
  description: ABOUT,
  openGraph: { type: "website", siteName: "CrossPOV", title: "CrossPOV privacy policy", description: ABOUT, url: "/privacy", images: [PREVIEW] },
  twitter: { card: "summary_large_image", title: "CrossPOV privacy policy", description: ABOUT, images: [PREVIEW] },
};

const CONTACT = "contact@crosspov.com";
const UPDATED = "25 November 2026";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-3">
      <h2 className="pt-f4 text-[1.125rem] font-medium text-white">{title}</h2>
      {children}
    </section>
  );
}

function List({ items }: { items: React.ReactNode[] }) {
  return (
    <ul className="space-y-2.5">
      {items.map((it, i) => (
        <li key={i} className="flex gap-3">
          <span aria-hidden="true" className="mt-[0.6em] size-1.5 shrink-0 rounded-full bg-zinc-600" />
          <span>{it}</span>
        </li>
      ))}
    </ul>
  );
}

export default function Privacy() {
  return (
    <article style={{ "--y": "16px" } as React.CSSProperties} className="hero-in mx-auto max-w-[680px] px-5 pt-f7 pb-f6 text-[15px] leading-[1.618] text-zinc-400 sm:px-8">
      <h1 className="display text-[clamp(2.618rem,6vw,4.236rem)]">Privacy policy</h1>
      <p className="mt-2 text-[13px] text-zinc-500">Last updated {UPDATED}</p>

      <div className="mt-6 space-y-4">
        <Section title="Summary">
          <p>
            CrossPOV is a Windows app that records your own screen and saves clips to your PC. To find streamers you played
            against, it looks up your finished matches and checks public Twitch data. It has no user accounts, no ads and no
            analytics, and it never uploads your clips.
          </p>
        </Section>

        <Section title="What the app stores on your PC">
          <List
            items={[
              "Your settings, including the Riot ID and region you enter (or your Riot sign-in, once available).",
              "Your clips and their thumbnails, in the clip folder you choose. You can delete them at any time.",
              "Summaries of your recent matches (up to 50) and which streamers were found in them.",
              "A temporary replay buffer while the game is open, which is overwritten continuously and cleared when recording stops.",
            ]}
          />
        </Section>

        <Section title="What is sent to the CrossPOV server">
          <List
            items={[
              "Your Riot ID and region, to look up your latest finished match.",
              "A match id, to check which players in it were streaming.",
              <>If you use &ldquo;Played against a streamer it missed?&rdquo;, the Twitch channel name you type.</>,
            ]}
          />
          <p>
            The server runs on Cloudflare. It keeps match data and streamer results in Cloudflare&rsquo;s cache for up to 7 days
            to avoid repeated lookups, and keeps no other records about you. Like any website, Cloudflare processes your IP
            address to deliver requests; CrossPOV uses it only for short-term rate limiting and does not store it.
          </p>
        </Section>

        <Section title="Streamers’ accounts">
          <p>
            To find streamers who play on other accounts, CrossPOV keeps a private list of which VALORANT accounts belong to which
            Twitch channels. An account is added only after a check: its name matches a channel that was live during the match, or
            the scoreboard in the channel&rsquo;s public VOD showed that exact match. The list holds the account&rsquo;s Riot player
            id, the Twitch channel, and when it was confirmed. It is kept on CrossPOV&rsquo;s own server, is never published,
            listed or searchable, and is only used to check the players of a match a user has played. A streamer who doesn&rsquo;t
            want their accounts kept can ask to be removed; their entries are deleted and never added again.
          </p>
          <p>The scoreboard scanner also reads the score shown on public VALORANT streams on Twitch and keeps those readings for 6 hours.</p>
        </Section>

        <Section title="Data from other services">
          <List
            items={[
              <>
                <b className="text-zinc-100">Match data</b> (players&rsquo; Riot IDs, agents, scores and kill times) comes from a VALORANT
                data service and is only requested after a match has ended. CrossPOV never shows other players&rsquo; information during a match.
              </>,
              <>
                <b className="text-zinc-100">Twitch</b>: public channel information and public past broadcasts (VODs), via Twitch&rsquo;s
                official API. Subscriber-only and deleted VODs are not accessed.
              </>,
            ]}
          />
        </Section>

        <Section title="What CrossPOV never does">
          <List
            items={[
              "Read game memory, inject code, or communicate with the VALORANT or Riot client on your PC.",
              "Sell or share your data, or use it for advertising.",
              "Upload your recordings or clips.",
            ]}
          />
        </Section>

        <Section title="Your choices">
          <List
            items={[
              "Turn off automatic streamer clips, or remove your Riot ID, in Settings.",
              "Delete clips from the app or your clip folder; uninstalling removes the app’s data folder.",
              <>
                Questions or removal requests (including streamers asking to have their accounts removed):{" "}
                <a href={`mailto:${CONTACT}`} className="text-white underline decoration-white/30 hover:decoration-white">{CONTACT}</a>
              </>,
            ]}
          />
        </Section>
      </div>
    </article>
  );
}
