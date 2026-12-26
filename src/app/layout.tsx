import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "ReelForge AI — Self-Learning Reels & Shorts Video Studio",
  description:
    "Paste an idea or script, attach reference images, generate animated 9:16 Reels & Shorts with appealing voiceover, surgical comment fixes, token optimization, and reinforcement learning.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-obsidian text-slate-100 antialiased">
        {children}
      </body>
    </html>
  );
}
