import { siAmd, siDiscord, siIntel, siKick, siNvidia, siTwitch, siValorant, siYoutube, type SimpleIcon } from "simple-icons";

/** Real brand marks from Simple Icons, monochrome (currentColor) unless a colour is given. */
const ICONS = {
  valorant: siValorant,
  twitch: siTwitch,
  youtube: siYoutube,
  kick: siKick,
  discord: siDiscord,
  nvidia: siNvidia,
  amd: siAmd,
  intel: siIntel,
} satisfies Record<string, SimpleIcon>;

export type Brand = keyof typeof ICONS;

export function BrandIcon({ name, size = 16, color, title }: { name: Brand; size?: number; color?: string; title?: string }) {
  const icon = ICONS[name];
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={color ?? "currentColor"} role={title ? "img" : undefined} aria-hidden={title ? undefined : true} aria-label={title}>
      <path d={icon.path} />
    </svg>
  );
}
