/**
 * Turns an error from the backend into a sentence a player can act on.
 * Known causes get a plain explanation; anything else keeps its own words,
 * without the "Error:" prefixes the backend and the browser add.
 */
export function friendlyError(err: unknown): string {
  const raw = (err instanceof Error ? err.message : String(err ?? "")).trim();
  const text = raw.replace(/^(?:\s*(?:Error|error|Uncaught)\s*:\s*)+/, "").trim();
  const t = text.toLowerCase();
  if (/(timed? ?out|timeout)/.test(t)) return "That took too long. Check your internet connection and try again.";
  if (/(dns|could not resolve|failed to fetch|network|connection (refused|reset|closed)|error sending request|offline|unreachable)/.test(t))
    return "Couldn't reach the internet. Check your connection and try again.";
  if (/(429|rate limit|too many requests)/.test(t)) return "Too many requests right now. Wait a minute and try again.";
  if (/(permission denied|access is denied|os error 5\b)/.test(t)) return "Windows blocked access to a file or folder. Close other apps that might be using it and try again.";
  if (/(no space|disk full|os error 112\b)/.test(t)) return "Your disk is full. Free up some space and try again.";
  if (/(being used by another process|os error 32\b)/.test(t)) return "Another app is using that file. Close it and try again.";
  if (!text) return "Something went wrong. Try again.";
  return text.charAt(0).toUpperCase() + text.slice(1);
}
