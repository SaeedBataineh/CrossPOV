import { useEffect, useState } from "react";
import { onUpdateStatus, retryUpdate, updateStatus, type UpdateStatus } from "../lib/backend";
import { Logo } from "./Icons";
import { friendlyError } from "../lib/errors";


const mb = (n: number) => `${(n / 1024 ** 2).toFixed(1)} MB`;

/** The startup check gives up on its own after 20 s; past this the screen lets the user in anyway. */
const CHECKING_MAX_MS = 30_000;

/** Live update state from the backend. */
export function useUpdateStatus(): UpdateStatus | null {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  useEffect(() => {
    let alive = true;
    let off: (() => void) | undefined;
    let gotEvent = false;
    const ask = () =>
      updateStatus().then(
        // An event that arrived while this call was in flight is newer: keep it.
        (s) => alive && setStatus((prev) => (gotEvent && prev ? prev : s)),
        () => alive && setStatus({ state: "upToDate", offline: true }),
      );
    // Listen first, then ask, so a result emitted in between can't be missed.
    onUpdateStatus((s) => {
      gotEvent = true;
      setStatus(s);
    }).then(
      (u) => {
        if (alive) off = u;
        else u();
        if (alive) void ask();
      },
      () => alive && void ask(),
    );
    return () => {
      alive = false;
      off?.();
    };
  }, []);

  // While it says "checking", keep asking the backend (in case an event was
  // still missed) and never keep the user out for more than CHECKING_MAX_MS.
  const checking = status?.state === "checking";
  useEffect(() => {
    if (!checking) return;
    let alive = true;
    const started = Date.now();
    const timer = window.setInterval(() => {
      if (Date.now() - started > CHECKING_MAX_MS) {
        setStatus((s) => (s?.state === "checking" ? { state: "upToDate", offline: true } : s));
        return;
      }
      updateStatus().then(
        (s) => alive && setStatus((prev) => (prev?.state === "checking" ? s : prev)),
        () => {},
      );
    }, 1500);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [checking]);
  return status;
}

/**
 * Covers the whole app while it checks for, downloads or installs an update,
 * so an old version can't be used. Lets the user in once it's up to date (or
 * the check couldn't reach the internet).
 */
export function UpdateGate({ status }: { status: UpdateStatus | null }) {
  // A slow check says so, instead of looking stuck.
  const [slow, setSlow] = useState(false);
  const checking = status?.state === "checking";
  useEffect(() => {
    setSlow(false);
    if (!checking) return;
    const t = window.setTimeout(() => setSlow(true), 5000);
    return () => window.clearTimeout(t);
  }, [checking]);
  if (!status || status.state === "upToDate" || status.state === "waiting") return null;

  let title = "Checking for updates…";
  let detail = slow ? "Still checking. If your internet is slow, CrossPOV opens by itself in a few seconds." : "This only takes a moment.";
  let pct: number | null = null;
  if (status.state === "downloading") {
    title = `Updating to v${status.version}`;
    pct = status.total ? Math.min(100, (status.downloaded / status.total) * 100) : null;
    detail = status.total ? `${mb(status.downloaded)} of ${mb(status.total)}` : `${mb(status.downloaded)} downloaded`;
  } else if (status.state === "installing") {
    title = `Installing v${status.version}`;
    detail = "CrossPOV restarts by itself in a few seconds.";
    pct = 100;
  } else if (status.state === "failed") {
    title = status.version ? `Couldn't install v${status.version}` : "Couldn't update CrossPOV";
    detail = friendlyError(status.message);
  }

  return (
    <div className="update-gate" role="alertdialog" aria-modal="true" aria-labelledby="update-title" aria-describedby="update-detail">
      <div className="update-box">
        <Logo size={40} />
        <h2 id="update-title">{title}</h2>
        <p id="update-detail" className="muted">{detail}</p>
        {status.state !== "failed" && (
          <div className="bar update-bar">
            <i className={pct == null ? "indeterminate" : undefined} style={pct == null ? undefined : { width: `${pct}%` }} />
          </div>
        )}
        {status.state === "failed" && (
          <>
            <p className="small muted">CrossPOV needs the latest version to work. Check your internet connection and try again.</p>
            <button type="button" className="b r" onClick={() => void retryUpdate()}>Try again</button>
          </>
        )}
        <span className="m tiny dim">current version v{__APP_VERSION__}</span>
      </div>
    </div>
  );
}
