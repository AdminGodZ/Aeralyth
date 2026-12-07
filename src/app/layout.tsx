import type { Metadata } from "next";
import { Figtree, Geist, Geist_Mono } from "next/font/google";
import { headers } from "next/headers";
import { AccentColorScript } from "@/components/accent-color-script";
import { CspNonceProvider } from "@/components/csp-nonce-provider";
import { ThemeProvider } from "@/components/theme-provider";
import { cn } from "@/lib/utils";
import "./globals.css";

// Only Geist is preloaded: the dashboard and the sign-in page set every word
// in it. Figtree heads the share and invitation pages alone, and Geist Mono
// appears in a few settings and dialogs, so both load when first used instead
// of competing with the styles and scripts of every page.
const figtree = Figtree({
  variable: "--font-figtree",
  subsets: ["latin"],
  preload: false,
});

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
  preload: false,
});

export const metadata: Metadata = {
  title: {
    default: "Aeralyth",
    template: "Aeralyth - %s",
  },
  description: "A simple, performant, self-hosted cloud.",
  icons: {
    icon: [
      {
        url: "/aeralyth_logo_light.svg",
        type: "image/svg+xml",
        media: "(prefers-color-scheme: light)",
      },
      {
        url: "/aeralyth_logo_dark.svg",
        type: "image/svg+xml",
        media: "(prefers-color-scheme: dark)",
      },
    ],
  },
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const nonce = (await headers()).get("x-nonce") ?? undefined;

  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={cn(
        "h-full antialiased",
        geistSans.variable,
        figtree.variable,
        geistMono.variable,
      )}
    >
      <body className="min-h-full flex flex-col">
        <AccentColorScript nonce={nonce} />
        <CspNonceProvider nonce={nonce}>
          <ThemeProvider
            attribute="class"
            defaultTheme="system"
            enableSystem
            disableTransitionOnChange
          >
            {children}
          </ThemeProvider>
        </CspNonceProvider>
      </body>
    </html>
  );
}
