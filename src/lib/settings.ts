// Shape must match `Settings` in src-tauri/src/settings.rs (camelCase JSON).
export type Resolution = "native" | "1440p" | "1080p" | "720p";
export type Quality = "low" | "medium" | "high" | "max";
export type Encoder = "auto" | "nvenc" | "amf" | "qsv" | "cpu";
type Container = "mp4" | "mkv";
type DownloadQuality = "source" | "1080p" | "720p";
type AudioMode = "game" | "desktop";

/** An extra app whose sound goes into clips, e.g. Discord. */
export interface AppAudio {
  exe: string;
  enabled: boolean;
  volume: number; // 0-200
  /** Its own audio track in clips (2-6); 0 or missing picks the next free one. */
  track?: number;
}

export const REGIONS = [
  { value: "eu", label: "Europe" },
  { value: "na", label: "North America" },
  { value: "ap", label: "Asia Pacific" },
  { value: "kr", label: "Korea" },
  { value: "br", label: "Brazil" },
  { value: "latam", label: "Latin America" },
] as const;

/** A game you added: its program file name and what to call it. */
interface CustomGame {
  exe: string;
  name: string;
}

/** Every clutch size the app can find, smallest first. */
export const CLUTCH_SIZES = ["1v2", "1v3", "1v4", "1v5", "2v4", "2v5"];

export interface Settings {
  // Account
  /** "Name#TAG", used only to look up your own matches. */
  riotId: string;
  region: string;
  serverUrl: string;
  // Recording
  fps: number;
  resolution: Resolution;
  quality: Quality;
  /** Mbit/s; 0 = automatic (from quality, resolution and frame rate). */
  bitrateMbps: number;
  encoder: Encoder;
  format: Container;
  codec: "h264" | "h265";
  /** The video format was picked (in Settings, or once by the app when it moved this PC to H.265). Until then the app switches to H.265 wherever this PC records and plays it. */
  codecChosen: boolean;
  /** CrossPOV's own player can play H.265 on this PC (checked by the app window). */
  h265Plays: boolean;
  /** The game's whole screen (smooth), or just its window. */
  captureMode: "window" | "screen";
  // Which games to record
  /** Any app running fullscreen counts as a game. */
  recordFullscreen: boolean;
  customGames: CustomGame[];
  /** Programs never recorded (exe names). */
  ignoredGames: string[];
  // Hotkey and replay buffer
  hotkey: string;
  bufferSeconds: number;
  clipSound: boolean;
  /** VALORANT: clip your multikills by themselves after each match, for these kill counts in a round (5 = ace). */
  autoClip: boolean;
  autoClipKills: number[];
  /** VALORANT: also clip your clutches (last alive vs 2+, or one of two alive vs 4 or 5). */
  autoClipClutches: boolean;
  /** Clutches (yours and teammates' POVs): only rounds your team won. */
  clutchWonOnly: boolean;
  /** Clutches (yours and teammates' POVs): which sizes to clip, e.g. "1v3". */
  clutchSizes: string[];
  // Audio
  audioMode: AudioMode;
  gameAudio: boolean;
  gameVolume: number;
  apps: AppAudio[];
  microphone: boolean;
  micDevice: string;
  micVolume: number;
  micNoiseSuppression: boolean;
  /** The game's (or desktop's) and the mic's own audio tracks (2-6); 0 picks the next free one. Track 1 always has everything. */
  gameTrack: number;
  micTrack: number;
  // Streamer clips
  streamerAuto: boolean;
  clipKilledYou: boolean;
  clipYouKilled: boolean;
  clipWholeRound: boolean;
  /** Teammates streaming on Twitch: their POV of your clutches. */
  clipTeamClutches: boolean;
  secondsBefore: number;
  secondsAfter: number;
  downloadQuality: DownloadQuality;
  sideBySide: boolean;
  grabAfterMatch: boolean;
  searchArchives: boolean;
  searchYoutubeKick: boolean;
  vodWaitHours: number;
  // Storage
  clipFolder: string;
  storageLimitGb: number; // 0 = no limit
  pruneOldest: boolean;
  // App
  startWithWindows: boolean;
  minimizeToTray: boolean;
  notifications: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  riotId: "",
  region: "eu",
  serverUrl: "https://crosspov.com",
  fps: 60,
  resolution: "1080p",
  quality: "high",
  bitrateMbps: 0,
  encoder: "auto",
  format: "mp4",
  codec: "h264",
  codecChosen: false,
  h265Plays: false,
  captureMode: "screen",
  recordFullscreen: true,
  customGames: [],
  ignoredGames: [],
  hotkey: "F9",
  bufferSeconds: 60,
  clipSound: true,
  autoClip: true,
  autoClipKills: [3, 4, 5],
  autoClipClutches: true,
  clutchWonOnly: true,
  clutchSizes: [...CLUTCH_SIZES],
  audioMode: "game",
  gameAudio: true,
  gameVolume: 100,
  apps: [],
  microphone: false,
  micDevice: "default",
  micVolume: 100,
  micNoiseSuppression: false,
  gameTrack: 0,
  micTrack: 0,
  streamerAuto: true,
  clipKilledYou: true,
  clipYouKilled: true,
  clipWholeRound: false,
  clipTeamClutches: true,
  secondsBefore: 60,
  secondsAfter: 60,
  downloadQuality: "source",
  sideBySide: true,
  grabAfterMatch: true,
  searchArchives: true,
  searchYoutubeKick: true,
  vodWaitHours: 48,
  clipFolder: "",
  storageLimitGb: 50,
  pruneOldest: true,
  startWithWindows: true,
  minimizeToTray: true,
  notifications: true,
};

const BASE_MBPS: Record<Quality, number> = { low: 8, medium: 15, high: 25, max: 50 };
const RES_FACTOR: Record<Resolution, number> = { native: 1.3, "1440p": 1.5, "1080p": 1, "720p": 0.6 };

/** Rough bitrate the recorder will target; also used for the size estimate in Settings. */
export function targetMbps(s: Pick<Settings, "quality" | "resolution" | "fps" | "bitrateMbps" | "codec">): number {
  if (s.bitrateMbps > 0) return s.bitrateMbps;
  const fpsFactor = Math.max(0.6, Math.sqrt(s.fps / 60));
  // H.265 looks the same at about 60% of H.264's bitrate (H265_FACTOR in ffmpeg.rs).
  const codecFactor = s.codec === "h265" ? 0.6 : 1;
  return BASE_MBPS[s.quality] * RES_FACTOR[s.resolution] * fpsFactor * codecFactor;
}

export function estimateClipMb(s: Settings): number {
  return (targetMbps(s) * s.bufferSeconds) / 8;
}
