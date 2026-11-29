import type { Metadata, Viewport } from "next";
import { Archivo, Inter } from "next/font/google";
import { SiteNav } from "@/components/SiteNav";
import { LegalFooter } from "@/components/LegalFooter";
import { RevealObserver } from "@/components/RevealObserver";
import "./globals.css";

// Archivo with its width axis, so headlines can run expanded (font-stretch: 125%).
const archivo = Archivo({ subsets: ["latin"], variable: "--font-archivo", axes: ["wdth"], display: "swap" });
const inter = Inter({ subsets: ["latin"], variable: "--font-inter", display: "swap" });

export const metadata: Metadata = {
  title: { default: "CrossPOV · Your play, and the streamer's view of it", template: "%s · CrossPOV" },
  description:
    "Free Windows app: press F9 to save a clip. In VALORANT, CrossPOV also gets the same fight from anyone in your match who was live on Twitch.",
  icons: { icon: "/favicon.svg" },
};

export const viewport: Viewport = { themeColor: "#09090b", colorScheme: "dark" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${archivo.variable} ${inter.variable}`}>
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
