import { lazy, StrictMode, Suspense, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { isDesktop, onWindowAwake, openLink } from "./lib/backend";

// The app (and its styles and fonts) loads only where it's shown, so the
// website's homepage doesn't download it.
const App = lazy(() => import("./App"));

// The desktop app always shows the app. The public website shows the
// landing page at "/", the privacy policy at "/privacy", and the app itself
// (in demo mode) at "/demo".
const Landing = lazy(() => import("./site/Landing"));
const Privacy = lazy(() => import("./site/Privacy"));

/** The app, started afresh (fresh data) each time the window wakes from the tray. */
function DesktopApp() {
  const [wake, setWake] = useState(0);
  useEffect(() => {
    const off = onWindowAwake(() => setWake((n) => n + 1));
    return () => void off.then((f) => f());
  }, []);
  return <App key={wake} />;
}

function Root() {
  if (isDesktop) return <DesktopApp />;
  const path = window.location.pathname.replace(/\/+$/, "");
  if (path.startsWith("/demo")) return <App />;
  if (path === "/privacy") return <Privacy />;
  return <Landing />;
}

// Web links (a streamer's Twitch, etc.) open in the default browser. The
// desktop window ignores target="_blank", so without this they do nothing.
if (isDesktop) {
  document.addEventListener("click", (e) => {
    const a = (e.target as HTMLElement | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!a || !/^https?:\/\//i.test(a.href) || a.origin === window.location.origin) return;
    e.preventDefault();
    openLink(a.href).catch((err) => console.error("could not open link", err));
  });
}

// No browser right-click menu (Back, Reload, Inspect...) in the desktop app.
// Text boxes keep theirs so copy and paste still work.
if (isDesktop) {
  window.addEventListener("contextmenu", (e) => {
    const t = e.target as HTMLElement | null;
    if (!t?.closest("input, textarea, [contenteditable='true']")) e.preventDefault();
  });
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Suspense fallback={null}>
      <Root />
    </Suspense>
  </StrictMode>,
);
