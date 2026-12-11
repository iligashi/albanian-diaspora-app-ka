import { AppShell } from "@/components/shared/app-shell"
import { requireUser } from "@/lib/auth/session"
import { disabledRoutes } from "@/lib/features"
import { Notification } from "@/lib/models"
import { getVendorForUser } from "@/lib/services/vendor"
import { logout } from "../(auth)/actions"

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser()
  const unread = await Notification.countDocuments({ user: user.id, readAt: null })

  // Gift shops don't see bookings and service providers don't see gift orders.
  // Capabilities switched off for the launch disappear from navigation for every role.
  let hiddenNav: string[] = disabledRoutes()
  if (user.role === "vendor") {
    const vendor = await getVendorForUser(user.id)
    if (!vendor) hiddenNav = [...hiddenNav, "/vendor/orders", "/vendor/bookings", "/vendor/catalog"]
    else hiddenNav = [...hiddenNav, vendor.kind === "gifts" ? "/vendor/bookings" : "/vendor/orders"]
  }

  return (
    <AppShell user={user} unread={unread} hiddenNav={hiddenNav} logoutAction={logout}>
      {children}
    </AppShell>
  )
}
