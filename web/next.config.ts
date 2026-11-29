import type { NextConfig } from "next";

const config: NextConfig = {
  devIndicators: false,
  images: {
    // Riot's own VALORANT art (maps and agents), served by valorant-api.com's media CDN.
    remotePatterns: [{ protocol: "https", hostname: "media.valorant-api.com" }],
    formats: ["image/avif", "image/webp"],
    minimumCacheTTL: 60 * 60 * 24 * 7,
  },
};

export default config;
