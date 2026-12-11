import { requireFeature } from "@/lib/features"

/** Outside the gift-delivery launch scope: 404 unless the feature is switched on. */
export default function Layout({ children }: { children: React.ReactNode }) {
  requireFeature("wallets")
  return children
}
