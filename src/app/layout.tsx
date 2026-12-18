import type { Metadata, Viewport } from "next";
// Вендоренный Geist (пакет geist) вместо next/font/google (аудит, приоритет
// 4.9): сборка больше не тянет шрифты из сети и не падает офлайн. CSS-
// переменные те же (--font-geist-sans / --font-geist-mono) — globals.css
// не меняется.
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import "./globals.css";
import { Toaster } from "@/components/ui/toaster";

export const metadata: Metadata = {
  title: "4C Engine Web · MOEX — уровни, профиль объёма, сканер",
  description:
    "Терминал для московской биржи: реальные рыночные данные (Finam Trade API / Т-Банк Invest API), уровни поддержки/сопротивления по профилю объёма, свипы, климаксы объёма, магнитные цели и сканер watchlist.",
  keywords: ["MOEX", "Московская биржа", "акции", "уровни", "volume profile", "POC", "скринер", "trading"],
  authors: [{ name: "4C Engine Web" }],
  icons: {
    // локальная иконка вместо внешнего CDN (аудит, приоритет 4.8): приватность
    // + офлайн-доступность
    icon: "/favicon.svg",
  },
  openGraph: {
    title: "4C Engine Web · MOEX",
    description: "Профильно-пивотные уровни S/R и сканер для акций Московской биржи на реальных данных биржи (Finam Trade API / Т-Банк Invest API)",
    type: "website",
  },
};

export const viewport: Viewport = {
  themeColor: "#0b0e11",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    // "dark" class is REQUIRED: the whole terminal is hand-painted dark hex
    // (bg-[#0b0e11]), but shadcn primitives (Toasts, Skeletons, ScrollArea
    // thumb) use semantic tokens from :root = WHITE. Without the class every
    // toast flashed as a white card over the dark terminal (audit 2-c/H2).
    <html lang="ru" suppressHydrationWarning className="dark">
      <body
        className={`${GeistSans.variable} ${GeistMono.variable} antialiased bg-background text-foreground`}
      >
        {children}
        <Toaster />
      </body>
    </html>
  );
}
