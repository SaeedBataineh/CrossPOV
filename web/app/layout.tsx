import type { Metadata, Viewport } from "next";
import { Big_Shoulders, IBM_Plex_Sans } from "next/font/google";
import { SiteNav } from "@/components/SiteNav";
import { LegalFooter } from "@/components/LegalFooter";
import { RevealObserver } from "@/components/RevealObserver";
import { DESCRIPTION, PREVIEW } from "@/lib/preview";
import "./globals.css";

// Big Shoulders (tall, narrow, from Chicago signage) for headlines; IBM Plex Sans for everything else.
const display = Big_Shoulders({ subsets: ["latin"], variable: "--font-display-face", weight: "variable", display: "swap" });
const sans = IBM_Plex_Sans({ subsets: ["latin"], variable: "--font-sans-face", weight: ["400", "500", "600"], display: "swap" });


export const metadata: Metadata = {
  metadataBase: new URL("https://crosspov.com"),
  title: { default: "CrossPOV · Your play. Their view.", template: "%s · CrossPOV" },
  description: DESCRIPTION,
  icons: { icon: "/favicon.svg" },
  // How the link looks when shared (Discord, X, Slack, iMessage...).
  openGraph: { type: "website", siteName: "CrossPOV", url: "/", title: "CrossPOV · Your play. Their view.", description: DESCRIPTION, images: [PREVIEW] },
  twitter: { card: "summary_large_image", title: "CrossPOV · Your play. Their view.", description: DESCRIPTION, images: [PREVIEW] },
};

// Discord colours a shared link's embed stripe with theme-color: the app's blue.
export const viewport: Viewport = { themeColor: "#3b9eff", colorScheme: "dark" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${display.variable} ${sans.variable}`}>
      <body>
        <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-lg focus:bg-white focus:px-3 focus:py-2 focus:text-zinc-950">
          Skip to content
        </a>
        <SiteNav />
        <main id="main">{children}</main>
        <LegalFooter />
        <RevealObserver />
      </body>
    </html>
  );
}
