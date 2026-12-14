import type { Metadata, Viewport } from "next"
import { Plus_Jakarta_Sans } from "next/font/google"
import { EnvironmentBanner } from "@/components/shared/primitives"
import { Toaster } from "@/components/ui/sonner"
import { deploymentLabel } from "@/lib/domain/app-env"
import { appEnv } from "@/lib/env"
import "./globals.css"

const sans = Plus_Jakarta_Sans({ subsets: ["latin", "latin-ext"], variable: "--font-sans", display: "swap" })

/** Set on a staging or demo deployment: it says so on every page, and asks search engines not to list it (review finding DC-005). */
const deployment = deploymentLabel(appEnv())

export const metadata: Metadata = {
  title: { default: "DiasporaConnect", template: "%s · DiasporaConnect" },
  description: "Pay bills, send gifts and book trusted home services for your family in Kosovo, from anywhere.",
  ...(deployment && { robots: { index: false, follow: false } }),
}

export const viewport: Viewport = {
  themeColor: "#c4161c",
  width: "device-width",
  initialScale: 1,
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={sans.variable}>
      <body className="min-h-screen font-sans">
        {deployment && <EnvironmentBanner label={deployment} />}
        {children}
        <Toaster position="top-right" richColors closeButton />
      </body>
    </html>
  )
}
