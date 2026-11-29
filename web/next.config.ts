import type { NextConfig } from "next";

/**
 * Built as plain static pages (web/out) that the build lays over the demo
 * app in dist/, served by the Cloudflare Worker. See scripts/build-site.mjs.
 */
const config: NextConfig = {
  output: "export",
  devIndicators: false,
  // No image server in a static site: Riot's map and agent art loads straight from its CDN.
  images: { unoptimized: true },
};

export default config;
