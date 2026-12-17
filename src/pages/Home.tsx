import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Select } from "../components/Select";
import { ArrowsClockwise, Check, GearSix, Play, Sword, User } from "@phosphor-icons/react";
import { TwitchTabIcon } from "../components/Icons";
import { MatchCard, type Show } from "../components/MatchCard";
import { SegmentedControl, type Segment } from "../components/SegmentedControl";
import type { Page } from "../components/Sidebar";
import { Keycap } from "../components/TopBar";
import { mapArt } from "../components/ValorantArt";
import { cardTitle, Notice } from "../components/ui";
import { deleteWithUndo } from "../lib/deleteClips";
import {
  addStreamerChannel,
  findMe,
  isDesktop,
  lookupLatestMatch,
  lookupStreamers,
  saveClipNow,
  shownMs,
  thumbSrc,
  type RecorderStatus,
  type ClipInfo,
  type MatchStreamers,
  type SuggestedStreamer,
  type MatchSummary,
  type WebStreamer,
} from "../lib/backend";
import { findPairs, matchOf } from "../lib/pairs";
import { REGIONS, type Settings } from "../lib/settings";
import type { Section as SettingsSection } from "./Settings";
import type { useMatches } from "../lib/useMatches";
import { formatDuration, formatSize, timeAgo, type useRecorder } from "../lib/useRecorder";
import { friendlyError } from "../lib/errors";

/** One stream the scoreboard scanner found in this match: the user picks which player it was. */
function Suggestion({ match, riotId, s, onAdded }: { match: MatchSummary; riotId: string; s: SuggestedStreamer; onAdded: (m: MatchStreamers) => void }) {
  const me = findMe(match, riotId);
  const team = match.players.filter((p) => p.team === s.team && p.puuid !== me?.puuid);
  const [puuid, setPuuid] = useState(team.length === 1 ? team[0].puuid : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const side = !me ? `team ${s.team}` : s.team === me.team ? "your team" : "the enemy team";

  async function link() {
    setBusy(true);
    setError("");
    try {
      onAdded(await addStreamerChannel(match.id, puuid, s.login, s.delaySec));
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(false);
    }
  }

  if (s.noVod) {
    return (
      <div className="soft-row">
        <span className="grow">
          <b><a href={`https://www.twitch.tv/${s.login}`} target="_blank" rel="noreferrer">{s.displayName || s.login}</a></b>{" "}
          <span className="muted">was live on {side}, but doesn't save their streams, so there's nothing to clip from this match. CrossPOV records them from now on, so your next match against them gets clips.</span>
        </span>
      </div>
    );
  }

  return (
    <div className="soft-row">
      <span className="grow">
        <b><a href={`https://www.twitch.tv/${s.login}`} target="_blank" rel="noreferrer">{s.displayName || s.login}</a></b>{" "}
        <span className="muted">was on {side} (found by their scoreboard). Which player were they?</span>
        {error && <span className="small bad" style={{ display: "block" }}>{error}</span>}
      </span>
      <Select label={`Which player was ${s.login}`} placeholder="Choose player" value={puuid} onChange={setPuuid} options={team.map((p) => ({ value: p.puuid, label: `${p.name}#${p.tag} · ${p.agent}` }))} />
      <button type="button" className="btn primary" disabled={!puuid || busy} onClick={() => void link()}>{busy ? "Checking…" : "Link"}</button>
    </div>
  );
}

/** "Missed a streamer?": link a player to a Twitch channel. Hidden behind a button. */
function AddChannel({ match, riotId, onAdded }: { match: MatchSummary; riotId: string; onAdded: (s: MatchStreamers) => void }) {
  const me = findMe(match, riotId);
  const others = match.players.filter((p) => p.puuid !== me?.puuid);
  const [open, setOpen] = useState(false);
  const [puuid, setPuuid] = useState("");
  const [channel, setChannel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      onAdded(await addStreamerChannel(match.id, puuid, channel.trim()));
      setChannel("");
      setOpen(false);
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(false);
    }
  }

  if (!open) return <button type="button" className="linkish muted" style={{ alignSelf: "flex-start" }} onClick={() => setOpen(true)}>Add a streamer we missed</button>;
  return (
    <form className="soft-box stack" onSubmit={(e) => void submit(e)}>
      <b>Add a streamer we missed</b>
      <span className="muted small">
        Clips follow the player you pick, so choose the right one. CrossPOV first checks the scoreboard in their VOD shows this game, so
        a wrong channel or player gets no clips. Once it checks out, the link is saved on CrossPOV's servers so everyone who plays them gets clips.
      </span>
      <div className="row-wrap" style={{ gap: 8 }}>
        <Select label="Player" placeholder="Which player?" value={puuid} onChange={setPuuid} options={others.map((p) => ({ value: p.puuid, label: `${p.name}#${p.tag} · ${me ? (p.team === me.team ? "teammate" : "enemy") : "player"} · ${p.agent}` }))} />
        <label className="field grow">
          <span className="sr-only">Twitch channel</span>
          <input placeholder="twitch.tv/channel" value={channel} onChange={(e) => setChannel(e.target.value)} spellCheck={false} />
        </label>
        <button type="submit" className="btn primary" disabled={busy || !puuid || channel.trim().length < 3}>{busy ? "Checking…" : "Check VOD"}</button>
        <button type="button" className="btn quiet" onClick={() => setOpen(false)}>Cancel</button>
      </div>
      {error && <span className="small bad">{error}</span>}
    </form>
  );
}

/** Website demo: look up any Riot ID's latest real match through this site's server. */
function DemoLookup({ onFound }: { onFound: (m: MatchSummary, riotId: string, web: WebStreamer[] | "checking" | undefined) => void }) {
  const [riotId, setRiotId] = useState("");
  const [region, setRegion] = useState("eu");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const id = riotId.trim();
      const m = await lookupLatestMatch(id, region);
      onFound(m, id, "checking");
      try {
        onFound(m, id, await lookupStreamers(m, findMe(m, id)?.puuid));
      } catch (err) {
        onFound(m, id, undefined);
        setError(`Streamer check failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="soft-row" onSubmit={(e) => void submit(e)}>
      <span className="grow"><b>Try it with a real match.</b> <span className="muted">Enter any Riot ID to load its latest match and see who was live.</span></span>
      <label className="field">
        <span className="sr-only">Riot ID</span>
        <input placeholder="Name#TAG" value={riotId} onChange={(e) => setRiotId(e.target.value)} spellCheck={false} />
      </label>
      <Select label="Region" value={region} onChange={setRegion} options={REGIONS.map((r) => ({ value: r.value, label: r.value.toUpperCase() }))} className="dd-narrow" />
      <button type="submit" className="btn primary" disabled={busy || !riotId.includes("#")}>{busy ? "Loading…" : "Look up"}</button>
      {error && <span className="small bad" role="alert" style={{ flexBasis: "100%" }}>{error}</span>}
    </form>
  );
}

/** What a match is searched by: map, agent, players, streamers. */
function matchText(m: MatchSummary, streamers?: MatchStreamers): string {
  return [m.map, m.mode, ...m.players.flatMap((p) => [p.name, p.agent]), ...(streamers?.players ?? []).map((p) => p.channel.displayName)].join(" ").toLowerCase();
}

/** Home: every match, with your clips and the streamers' clips from it. */
export default function Home({
  settings,
  matchesState,
  recorder,
  query,
  onNavigate,
  onOpen,
}: {
  settings: Settings;
  matchesState: ReturnType<typeof useMatches>;
  recorder: ReturnType<typeof useRecorder>;
  query: string;
  onNavigate: (p: Page, section?: SettingsSection) => void;
  onOpen: (c: ClipInfo) => void;
}) {
  const { matches, status, checking, checkNow, streamers, putStreamers, checkStreamers } = matchesState;
  const [rechecking, setRechecking] = useState<string | null>(null);
  const [recheckError, setRecheckError] = useState("");
  const [show, setShow] = useState<Show>("all");
  /** Website demo: a real match the visitor looked up. */
  const [looked, setLooked] = useState<{ match: MatchSummary; riotId: string; web?: WebStreamer[] | "checking" } | null>(null);

  const clips = recorder.clips;
  const pairs = useMemo(() => findPairs(clips, matches), [clips, matches]);
  const mineByMatch = useMemo(() => {
    const by = new Map<string, ClipInfo[]>();
    for (const c of clips) {
      if (c.kind !== "mine") continue;
      const m = matchOf(c, matches);
      if (m) by.set(m.id, [...(by.get(m.id) ?? []), c].sort((a, b) => a.createdMs - b.createdMs));
    }
    return by;
  }, [clips, matches]);

  const withStreamers = (m: MatchSummary) => Boolean(streamers[m.id]?.players.length);
  const q = query.trim().toLowerCase();
  const shown = matches.filter(
    (m) =>
      (show === "all" || (show === "streamers" ? withStreamers(m) : mineByMatch.has(m.id))) &&
      (!q || matchText(m, streamers[m.id]).includes(q)),
  );
  const all = looked && show !== "mine" ? [looked.match, ...shown.filter((m) => m.id !== looked.match.id)] : shown;

  async function recheck(id: string) {
    setRechecking(id);
    setRecheckError("");
    try {
      await checkStreamers(id);
    } catch (err) {
      setRecheckError(String(err));
    } finally {
      setRechecking(null);
    }
  }

  const tabs: Segment<Show>[] = [
    { id: "all", label: "All matches", Icon: Sword },
    { id: "streamers", label: "With streamers", n: matches.filter(withStreamers).length, Icon: TwitchTabIcon },
    { id: "mine", label: "My clips only", Icon: User },
  ];

  return (
    <section className="page wide" aria-label="Home">
      {status && !status.configured && isDesktop && matches.length > 0 && (
        <Notice tone="warn">
          Add your Riot ID so CrossPOV can find your matches and the streamers in them.{" "}
          <button type="button" className="linkish" onClick={() => onNavigate("settings", "account")}>Add Riot ID</button>
        </Notice>
      )}
      {status?.error && status.configured && <Notice tone="bad">{friendlyError(status.error)}</Notice>}
      {recheckError && <Notice tone="bad">{friendlyError(recheckError)}</Notice>}

      <div className="grid items-start gap-5 min-[1280px]:grid-cols-[minmax(0,1fr)_320px]">
      <div className="flex min-w-0 flex-col gap-4">
      {/* Narrower windows: the summary sits above the matches; wide ones show it in the side panel. */}
      {matches.length > 0 && (
        <div className="min-[1280px]:hidden">
          <Summary matches={matches} clips={clips} streamers={streamers} />
        </div>
      )}

      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-[#222225]">
        <SegmentedControl label="Show" value={show} segments={tabs} onChange={setShow} hideZero />
        {isDesktop && (
          <button
            type="button"
            onClick={() => void checkNow()}
            disabled={checking || !status?.configured}
            title={status?.lastCheckMs ? `Last checked ${timeAgo(status.lastCheckMs)}` : undefined}
            className="mb-1.5 inline-flex h-9 items-center gap-2 rounded-[10px] border-0 bg-white/[0.05] px-3.5 text-[13px] font-medium text-zinc-200 ring-1 ring-white/[0.07] transition-colors duration-150 ease-out hover:bg-white/[0.1] hover:text-white focus-visible:ring-2 focus-visible:ring-white/60 focus-visible:outline-none disabled:opacity-50"
          >
            <ArrowsClockwise size={14} weight="bold" aria-hidden className={checking ? "animate-spin motion-reduce:animate-none" : undefined} />
            {checking ? "Checking…" : "Check for new matches"}
          </button>
        )}
      </div>

      {!isDesktop && (
        <DemoLookup
          onFound={(m, riotId, web) => {
            setLooked({ match: m, riotId, web });
          }}
        />
      )}
      {all.length ? (
        <div className="stagger flex flex-col gap-3">
          {all.map((m) =>
            m.id === looked?.match.id ? (
              <MatchCard key={m.id} match={m} riotId={looked.riotId} clips={[]} web={looked.web} onOpen={onOpen} />
            ) : (
              <MatchCard
                key={m.id}
                match={m}
                riotId={settings.riotId}
                notify={recorder.notify}
                clips={clips}
                myClips={mineByMatch.get(m.id)}
                pairs={pairs}
                show={show}
                streamers={streamers[m.id]}
                onOpen={onOpen}
                onDelete={(c) => void deleteWithUndo([c], `"${cardTitle(c)}"`, recorder.show, recorder.refreshClips)}
                actions={isDesktop && <CheckResult s={streamers[m.id]} busy={rechecking === m.id} onCheck={() => void recheck(m.id)} />}
              >
                {(streamers[m.id]?.suggested ?? []).map((s) => (
                  <Suggestion key={s.login} match={m} riotId={settings.riotId} s={s} onAdded={putStreamers} />
                ))}
                {isDesktop && <AddChannel match={m} riotId={settings.riotId} onAdded={putStreamers} />}
              </MatchCard>
            ),
          )}
        </div>
      ) : matches.length || !isDesktop ? (
        <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-white/[0.08] bg-zinc-900/40 px-6 py-16 text-center">
          <b className="text-[17px] font-semibold tracking-[-0.02em] text-white">{matches.length ? "Nothing matches" : "No matches yet"}</b>
          <span className="max-w-sm text-[13.5px] text-zinc-400">{matches.length ? "Try another search or tab." : "Play a match. It shows up a minute or two after it ends."}</span>
        </div>
      ) : (
        <Welcome settings={settings} onRiotId={() => onNavigate("settings", "account")} />
      )}
      </div>

      <aside className="sticky top-0 hidden flex-col gap-4 min-[1280px]:flex" aria-label="Overview">
        {matches.length > 0 && <Summary matches={matches} clips={clips} streamers={streamers} />}
        <RecorderCard status={recorder.status} settings={settings} clips={clips} onSaving={() => recorder.notify("Saving clip…", "info")} onSettings={() => onNavigate("settings")} onClipSettings={() => onNavigate("settings", "account")} />
        <RecentClips clips={clips} onOpen={onOpen} onAll={() => onNavigate("clips")} />
      </aside>
      </div>
    </section>
  );
}

// ---------- First run ----------

/** Before the first match: what CrossPOV does, and the one thing to set up. */
function Welcome({ settings, onRiotId }: { settings: Settings; onRiotId: () => void }) {
  const step = "flex gap-3 text-left";
  const num = "grid size-6 shrink-0 place-items-center rounded-full bg-white/[0.08] text-[12px] font-semibold text-white";
  return (
    <div className="flex flex-col gap-5 rounded-2xl border border-white/[0.06] bg-zinc-900/60 px-6 py-7">
      <div>
        <b className="text-[19px] font-semibold tracking-[-0.02em] text-white">Welcome to CrossPOV</b>
        <p className="m-0 mt-1 max-w-xl text-[13.5px] text-zinc-400">
          CrossPOV records your games, clips your best moments, and finds streamers you played with or against, so you can watch the same fight from their side.
        </p>
      </div>
      <ol className="m-0 flex list-none flex-col gap-3 p-0 text-[13.5px] text-zinc-300">
        <li className={step}>
          <span className={num}>{settings.riotId ? <Check size={13} weight="bold" aria-label="Done" /> : "1"}</span>
          <span>
            {settings.riotId ? <>Riot ID added: <b className="text-white">{settings.riotId}</b></> : <>Add your Riot ID so CrossPOV can find your matches.</>}{" "}
            {!settings.riotId && <button type="button" className="btn primary sm-btn ml-1" onClick={onRiotId}>Add Riot ID</button>}
          </span>
        </li>
        <li className={step}>
          <span className={num}>2</span>
          <span>Play VALORANT. Recording starts by itself, and your multikills and clutches get clipped for you.</span>
        </li>
        <li className={step}>
          <span className={num}>3</span>
          <span>
            Press <Keycap>{settings.hotkey}</Keycap> any time to save the last {settings.bufferSeconds} seconds. Your matches show up here a minute or two after they end, with any streamers who were in them.
          </span>
        </li>
      </ol>
    </div>
  );
}

// ---------- Streamer check ----------

/** Each match is checked for streamers once: until then a button, after that the result. */
function CheckResult({ s, busy, onCheck }: { s?: MatchStreamers; busy: boolean; onCheck: () => void }) {
  if (s?.checkedMs && !s.error) {
    const n = s.players.length + (s.suggested?.length ?? 0);
    return (
      <p className="muted small" style={{ margin: 0 }}>
        {n ? `Checked for streamers: ${n === 1 ? "1 streamer" : `${n} streamers`} found` : "Checked for streamers: no streamers found"}
      </p>
    );
  }
  return (
    <button type="button" className="btn quiet" style={{ alignSelf: "flex-start" }} onClick={onCheck} disabled={busy}>
      {busy ? "Checking…" : s?.error ? "Try checking again" : "Check for streamers"}
    </button>
  );
}

// ---------- Summary strip ----------

/** One figure: what it counts, the number, and the detail under it. */
function Tile({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="min-w-0 px-5 py-4">
      <div className="text-[11.5px] font-semibold tracking-[0.08em] text-zinc-500 uppercase">{label}</div>
      <div className="mt-2 text-[34px] leading-none font-semibold tracking-[-0.04em] text-white tabular-nums">{value}</div>
      {sub && <div className="mt-2 truncate text-[12.5px] text-zinc-400 tabular-nums">{sub}</div>}
    </div>
  );
}

/** Recent form at a glance: win rate, K/D, saved clips, streamer matches. */
function Summary({ matches, clips, streamers }: { matches: MatchSummary[]; clips: ClipInfo[]; streamers: Record<string, MatchStreamers> }) {
  const theirs = clips.filter((c) => c.kind === "theirs").length;
  const withStreamers = matches.filter((m) => streamers[m.id]?.players.length).length;
  const met = new Set(Object.values(streamers).flatMap((s) => s.players.map((p) => p.channel.login))).size;

  return (
    <div className="grid grid-cols-2 divide-x divide-white/[0.06] rounded-2xl border border-white/[0.06] bg-zinc-900/60">
      <Tile
        label="Saved clips"
        value={clips.length}
        sub={`${clips.length - theirs} yours · ${theirs} from streamers`}
      />
      <Tile
        label="Streamer matches"
        value={withStreamers}
        sub={`${met} ${met === 1 ? "streamer" : "streamers"} met`}
      />
    </div>
  );
}

// ---------- Side panel ----------

const card = "rounded-2xl border border-white/[0.06] bg-zinc-900/80 p-4 shadow-[0_12px_32px_-22px_rgba(0,0,0,0.8)]";

/** The recorder: what it's doing, the hotkey, and Save clip while recording. */
function RecorderCard({ status, settings, clips, onSaving, onSettings, onClipSettings }: { status: RecorderStatus | null; settings: Settings; clips: ClipInfo[]; onSaving: () => void; onSettings: () => void; onClipSettings: () => void }) {
  const state = status?.state;
  const recording = state === "recording";
  const bad = state === "error" || state === "noFfmpeg";
  const line = !isDesktop ? "Recording works in the Windows app" : recording ? `Recording${status?.game?.name ? ` ${status.game.name}` : ""}` : bad ? "Recorder stopped" : state === "waiting" ? "Waiting for a game" : "Starting…";
  const dot = !isDesktop ? "bg-zinc-500" : recording ? "bg-[#FF453A]" : bad ? "bg-[#FFD60A]" : "bg-zinc-500";
  const used = clips.reduce((n, c) => n + c.sizeBytes, 0);
  const limit = settings.storageLimitGb * 1024 ** 3;
  const pct = limit ? Math.min(100, (used / limit) * 100) : 0;
  return (
    <section className={card} aria-label="Recorder">
      <div className="flex items-center justify-between gap-2">
        <h2 className="m-0 text-[14px] font-semibold text-white">Recorder</h2>
        <button type="button" onClick={onSettings} title="Recording settings" aria-label="Recording settings" className="grid size-7 place-items-center rounded-lg border-0 bg-transparent text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-white focus-visible:ring-2 focus-visible:ring-white/60 focus-visible:outline-none">
          <GearSix size={15} weight="bold" aria-hidden />
        </button>
      </div>
      <p className="m-0 mt-2 flex items-center gap-2 text-[13px] text-zinc-200">
        <span className={`size-2 shrink-0 rounded-full ${dot}`} aria-hidden />
        <span className="min-w-0 truncate">{line}</span>
      </p>
      {isDesktop && bad && (
        <p className="m-0 mt-2 text-[12.5px] text-zinc-300">
          {friendlyError(status?.message || "Something stopped the recorder.")}{" "}
          <button type="button" className="linkish" onClick={onSettings}>Recording settings</button>
        </p>
      )}
      {isDesktop && state === "waiting" && <p className="m-0 mt-1 text-[12.5px] text-zinc-400">Recording starts by itself when you open a game.</p>}
      <p className="m-0 mt-3 flex flex-wrap items-center gap-1.5 text-[13px] text-zinc-400">
        Press <Keycap>{settings.hotkey}</Keycap> to save the last <span className="tabular-nums text-zinc-200">{settings.bufferSeconds} s</span>, even while you play
      </p>
      {isDesktop && clips.length > 0 && (
        <div className="mt-3">
          <div className="flex items-center justify-between text-[12.5px] text-zinc-400">
            <span>Space for clips</span>
            <span className={`tabular-nums ${pct > 90 ? "text-[#e0b84c]" : "text-zinc-300"}`}>{formatSize(used)}{limit ? ` of ${settings.storageLimitGb} GB` : ""}</span>
          </div>
          {limit > 0 && (
            <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/[0.06]" aria-hidden>
              <div className={`h-full rounded-full ${pct > 90 ? "bg-[#e0b84c]" : "bg-zinc-400"}`} style={{ width: `${pct}%` }} />
            </div>
          )}
          {pct > 90 && (
            <p className="m-0 mt-1.5 text-[12px] text-[#e0b84c]">
              Nearly full: your oldest clips get deleted to make room.{" "}
              <button type="button" className="linkish" onClick={onClipSettings}>Change the limit</button>
            </p>
          )}
        </div>
      )}
      {recording && (
        <button
          type="button"
          onClick={() => {
            onSaving();
            void saveClipNow();
          }}
          className="mt-3 h-9 w-full rounded-[10px] border-0 bg-white text-[13px] font-semibold text-zinc-950 transition-colors hover:bg-zinc-200 focus-visible:ring-2 focus-visible:ring-white/60 focus-visible:outline-none"
        >
          Save clip now
        </button>
      )}
    </section>
  );
}

/** Your newest clips, so the last thing you saved is one click away. */
function RecentClips({ clips, onOpen, onAll }: { clips: ClipInfo[]; onOpen: (c: ClipInfo) => void; onAll: () => void }) {
  const recent = [...clips].sort((a, b) => shownMs(b) - shownMs(a)).slice(0, 5);
  return (
    <section className={card} aria-label="Recent clips">
      <div className="flex items-center justify-between gap-2">
        <h2 className="m-0 text-[14px] font-semibold text-white">Recent clips</h2>
        {clips.length > 0 && (
          <button type="button" onClick={onAll} className="rounded-md border-0 bg-transparent px-1.5 py-0.5 text-[12.5px] font-medium text-zinc-400 transition-colors hover:text-white focus-visible:ring-2 focus-visible:ring-white/60 focus-visible:outline-none">
            See all
          </button>
        )}
      </div>
      {recent.length ? (
        <ul className="m-0 mt-2 flex list-none flex-col p-0">
          {recent.map((c) => {
            const src = thumbSrc(c.thumb) ?? mapArt(c.map);
            return (
              <li key={c.path}>
                <button type="button" onClick={() => onOpen(c)} className="group flex w-full items-center gap-3 rounded-xl border-0 bg-transparent p-1.5 text-left transition-colors hover:bg-white/[0.05] focus-visible:ring-2 focus-visible:ring-white/60 focus-visible:outline-none">
                  <span className="relative grid h-10 w-[70px] shrink-0 place-items-center overflow-hidden rounded-lg bg-zinc-800 text-zinc-500">
                    {src ? <img src={src} alt="" className="absolute inset-0 size-full object-cover" /> : <Play size={14} weight="bold" aria-hidden />}
                    {c.durationSec != null && <span className="absolute right-1 bottom-1 rounded bg-black/70 px-1 text-[10px] leading-4 text-white tabular-nums">{formatDuration(c.durationSec)}</span>}
                  </span>
                  <span className="flex min-w-0 flex-col">
                    <b className="truncate text-[13px] font-medium text-zinc-100">{cardTitle(c)}</b>
                    <span className="truncate text-[12px] text-zinc-400">{[c.kind === "theirs" ? c.streamer : c.map ?? c.game, timeAgo(shownMs(c))].filter(Boolean).join(" · ")}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="m-0 mt-2 text-[13px] text-zinc-400">Clips you save show up here.</p>
      )}
    </section>
  );
}
