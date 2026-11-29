import Image from "next/image";
import { agentIcon, mapSplash } from "@/lib/valorant";

/**
 * Riot's own published map and agent images (lib/valorant.ts), shown as-is
 * through Next's image optimizer. When one isn't available, a plain text
 * label stands in; nothing is redrawn.
 */

export function MapImage({ map, sizes, priority, className = "" }: { map: string; sizes: string; priority?: boolean; className?: string }) {
  const src = mapSplash(map);
  if (!src) return <TextPlate text={map} />;
  return <Image src={src} alt="" fill sizes={sizes} priority={priority} className={`object-cover ${className}`} />;
}

export function AgentImage({ agent, size, className = "" }: { agent: string; size: number; className?: string }) {
  const src = agentIcon(agent);
  return (
    <span title={agent} className={`relative inline-grid shrink-0 place-items-center overflow-hidden bg-raised ${className}`} style={{ width: size, height: size }}>
      {src ? (
        <Image src={src} alt={agent} width={size * 2} height={size * 2} className="size-full object-cover" />
      ) : (
        <span className="text-[10px] font-semibold text-zinc-400">{agent.slice(0, 2).toUpperCase()}</span>
      )}
    </span>
  );
}

function TextPlate({ text }: { text: string }) {
  return <span className="absolute inset-0 grid place-items-center bg-raised text-[12px] font-semibold tracking-[0.12em] text-zinc-500 uppercase">{text}</span>;
}
