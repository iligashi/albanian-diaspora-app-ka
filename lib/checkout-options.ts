import "server-only"
import { isEnabled } from "./features"
import { walletOptions, type WalletOption } from "./wallet-options"

/** What the checkout forms may offer, given the features switched on. */
export type CheckoutOptions = { wallets: WalletOption[]; allowRepeat: boolean }

export async function checkoutOptions(userId: string): Promise<CheckoutOptions> {
  return {
    wallets: isEnabled("wallets") ? await walletOptions(userId) : [],
    allowRepeat: isEnabled("plans"),
  }
}
