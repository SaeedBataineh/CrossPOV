import { ArrowUpRight } from "@phosphor-icons/react";
import type { Section as SettingsSection } from "./Settings";
import type { Page } from "../components/Sidebar";
import { Avatar, Notice } from "../components/ui";
import { findMe, isDesktop, type ClipInfo } from "../lib/backend";
import { allStreamers, progress, streamerLabel } from "../lib/matchInfo";
import type { Settings } from "../lib/settings";
import { matchTimeAgo, type useMatches } from "../lib/useMatches";
import { timeAgo, type useRecorder } from "../lib/useRecorder";

export default function Streamers({
  settings,
  recorder,
  matchesState,
  onNavigate,
  onOpen,
}: {
  settings: Settings;
  recorder: ReturnType<typeof useRecorder>;
  matchesState: ReturnType<typeof useMatches>;
  onNavigate: (p: Page, section?: SettingsSection) => void;
  onOpen: (c: ClipInfo) => void;
}) {
  const { matches, streamers } = matchesState;
  const rows = allStreamers(streamers)
    .map((r) => ({ ...r, match: matches.find((m) => m.id === r.matchId) }))
    .sort((a, b) => Date.parse(b.match?.startedAt ?? "") - Date.parse(a.match?.startedAt ?? ""));


  const nothingToClip = !settings.clipKilledYou && !settings.clipYouKilled && !settings.clipWholeRound && !settings.clipTeamClutches;

  /** The first saved clip of this streamer from this match. */
  const firstClip = (matchId: string, names: string[]) =>
    recorder.clips
      .filter((c) => c.kind === "theirs" && (!c.matchId || c.matchId === matchId) && names.some((n) => n.toLowerCase() === c.streamer?.toLowerCase()))
      .sort((a, b) => (a.round ?? 0) - (b.round ?? 0))[0];

  return (
    <section className="page" aria-label="Streamers">
      <div className="tabs-row plain">
        <p className="muted" style={{ margin: 0 }}>Everyone who was live in your matches, and how their side is coming along.</p>
        <button type="button" className="btn quiet sm-btn" onClick={() => onNavigate("settings", "streamers")}>Streamer clip settings</button>
      </div>
      {isDesktop && (
        <p className="muted small" style={{ margin: 0 }}>
          Played with a streamer who isn't listed? Find the match on Home and use <b>Add a streamer we missed</b> on that match.{" "}
          <button type="button" className="linkish" onClick={() => onNavigate("home")}>Go to Home</button>
        </p>
      )}
      {nothingToClip && <Notice tone="warn">Every kind of streamer clip is turned off in Settings, so nothing will be downloaded.</Notice>}
      {!settings.streamerAuto && <Notice tone="warn">Auto-clipping streamers is off in Settings.</Notice>}

      {rows.length ? (
        <div className="table" role="table" aria-label="Streamers">
          <div className="table-row head" role="row">
            <span role="columnheader">Streamer</span>
            <span role="columnheader">Match</span>
            <span role="columnheader">Their side</span>
            <span role="columnheader"><span className="sr-only">Watch</span></span>
          </div>
          {rows.map(({ matchId, player: p, match }) => {
            const who = match?.players.find((x) => x.puuid === p.puuid);
            const me = match ? findMe(match, settings.riotId) : undefined;
            const mate = Boolean(me && who && who.team === me.team);
            const l = streamerLabel(p, mate);
            const pct = p.status === "working" && !p.checking && !mate ? progress(p) : null;
            const clip = firstClip(matchId, [p.channel.login, p.channel.displayName]);
            return (
              // Only the name opens their channel, so a stray click on the row doesn't leave the app.
              <div key={`${matchId}-${p.puuid}`} className="table-row" role="row">
                <span role="cell" className="row" style={{ gap: 12, minWidth: 0 }}>
                  <Avatar name={p.channel.displayName} avatar={p.channel.avatar} agent={who?.agent} size={36} />
                  <span className="stack" style={{ gap: 2, minWidth: 0 }}>
                    <a className="row" style={{ gap: 4, minWidth: 0 }} href={`https://www.twitch.tv/${p.channel.login}`} target="_blank" rel="noreferrer" title={`Open ${p.channel.displayName} on Twitch`}><b className="ellipsis">{p.channel.displayName}</b><ArrowUpRight size={13} weight="bold" className="out" aria-hidden /></a>
                    <span className="muted small ellipsis">{["Twitch", mate ? "Teammate" : me && who ? "Enemy" : null, who?.agent].filter(Boolean).join(" · ")}</span>
                  </span>
                </span>
                <span role="cell" className="muted">{match ? `${match.map} · ${matchTimeAgo(match.startedAt)}` : ""}{p.fights ? ` · ${p.fights} fight${p.fights === 1 ? "" : "s"}` : ""}</span>
                <span role="cell" className="stack" style={{ gap: 6 }}>
                  <span className={`small ${l.tone}`} title={p.message ?? undefined}>{l.text}</span>
                  {pct != null && pct < 100 && <span className="bar" style={{ width: 160 }}><i style={{ width: `${Math.max(4, pct)}%` }} /></span>}
                </span>
                <span role="cell" style={{ justifySelf: "end" }}>
                  {clip && <button type="button" className="btn sm-btn" onClick={() => onOpen(clip)}>Watch</button>}
                </span>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="empty-state">
          <b>No streamers yet</b>
          <span>
            {isDesktop
              ? `When someone in your match was streaming, they show up here and their clips download after the match.${matchesState.status?.lastCheckMs ? ` Last checked for new matches ${timeAgo(matchesState.status.lastCheckMs)}.` : ""}`
              : "The website demo can't download clips. Try a match lookup on the Home page."}
          </span>
        </div>
      )}
    </section>
  );
}
