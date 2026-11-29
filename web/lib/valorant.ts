/**
 * Riot's own VALORANT map and agent art, served by valorant-api.com's media CDN
 * (allowed for fan projects under Riot's "Legal Jibber Jabber" policy). Images
 * load by UUID, so no API call is needed. Same table as the desktop app's
 * `src/components/ValorantArt.tsx`.
 */
const CDN = "https://media.valorant-api.com";
const key = (name: string) => name.toLowerCase().replace(/[^a-z]/g, "");

const AGENTS: Record<string, string> = {
  astra: "41fb69c1-4189-7b37-f117-bcaf1e96f1bf",
  breach: "5f8d3a7f-467b-97f3-062c-13acf203c006",
  brimstone: "9f0d8ba9-4140-b941-57d3-a7ad57c6b417",
  chamber: "22697a3d-45bf-8dd7-4fec-84a9e28c69d7",
  clove: "1dbf2edd-4729-0984-3115-daa5eed44993",
  cypher: "117ed9e3-49f3-6512-3ccf-0cada7e3823b",
  deadlock: "cc8b64c8-4b25-4ff9-6e7f-37b4da43d235",
  fade: "dade69b4-4f5a-8528-247b-219e5a1facd6",
  gekko: "e370fa57-4757-3604-3648-499e1f642d3f",
  harbor: "95b78ed7-4637-86d9-7e41-71ba8c293152",
  iso: "0e38b510-41a8-5780-5e8f-568b2a4f2d6c",
  jett: "add6443a-41bd-e414-f6ad-e58d267f4e95",
  kayo: "601dbbe7-43ce-be57-2a40-4abd24953621",
  killjoy: "1e58de9c-4950-5125-93e9-a0aee9f98746",
  neon: "bb2a4828-46eb-8cd1-e765-15848195d751",
  omen: "8e253930-4c05-31dd-1b6c-968525494517",
  phoenix: "eb93336a-449b-9c1b-0a54-a891f7921d69",
  raze: "f94c3b30-42be-e959-889c-5aa313dba261",
  reyna: "a3bfb853-43b2-7238-a4f1-ad90e9e46bcc",
  sage: "569fdd95-4d10-43ab-ca70-79becc718b46",
  skye: "6f2a04ca-43e0-be17-7f36-b3908627744d",
  sova: "320b2a48-4d9b-a075-30f1-1f93a9b638fa",
  tejo: "b444168c-4e35-8076-db47-ef9bf368f384",
  viper: "707eab51-4836-f488-046a-cda6bf494859",
  vyse: "efba5359-4016-a1e5-7626-b1ae76895940",
  waylay: "df1cb487-4902-002e-5c17-d28e83e78588",
  yoru: "7f94d92c-4234-0a36-9646-3a87eb8b5c89",
};

const MAPS: Record<string, string> = {
  abyss: "224b0a95-48b9-f703-1bd8-67aca101a61f",
  ascent: "7eaecc1b-4337-bbf6-6ab9-04b8f06b3319",
  bind: "2c9d57ec-4431-9c5e-2939-8f9ef6dd5cba",
  breeze: "2fb9a4fd-47b8-4e7d-a969-74b4046ebd53",
  corrode: "1c18ab1f-420d-0d8b-71d0-77ad3c439115",
  fracture: "b529448b-4d60-346e-e89e-00a4c527a405",
  haven: "2bee0dc9-4ffe-519b-1cbd-7fbe763a6047",
  icebox: "e2ad5c54-4114-a870-9641-8ea21279579a",
  lotus: "2fe4ed3a-450a-948b-6d6b-e89a78e680a9",
  pearl: "fd267378-4d1d-484f-ff52-77821ed10dc2",
  split: "d960549e-485c-e861-8d71-aa9d1aed12a2",
  sunset: "92584fbe-486a-b1b2-9faa-39b0f486b498",
};

/** Full 16:9 loading-screen art for a map. */
export function mapSplash(map: string): string | null {
  const id = MAPS[key(map)];
  return id ? `${CDN}/maps/${id}/splash.png` : null;
}

/** The wide banner strip used in match lists. */
export function mapBanner(map: string): string | null {
  const id = MAPS[key(map)];
  return id ? `${CDN}/maps/${id}/listviewicon.png` : null;
}

/** The agent's square portrait. */
export function agentIcon(agent: string): string | null {
  const id = AGENTS[key(agent)];
  return id ? `${CDN}/agents/${id}/displayicon.png` : null;
}

/** The agent's full-body artwork (transparent PNG). */
export function agentPortrait(agent: string): string | null {
  const id = AGENTS[key(agent)];
  return id ? `${CDN}/agents/${id}/fullportrait.png` : null;
}
