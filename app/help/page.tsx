import type { Metadata } from "next"
import Link from "next/link"
import { Logo } from "@/components/shared/primitives"
import { Button } from "@/components/ui/button"
import { getCurrentUser } from "@/lib/auth/session"
import { homeFor } from "@/lib/auth/token"
import { ACCEPT_BY_LOCAL_HOUR, ACCEPT_WITHIN_HOURS, CONFIRMATION_WINDOW_HOURS, DELIVER_BY_LOCAL_HOUR } from "@/lib/domain/deadlines"
import { FEE_POLICY } from "@/lib/domain/pricing"
import { SUPPORT_TOPICS, type SupportTopic } from "@/lib/domain/support"
import type { Feature } from "@/lib/domain/features"
import { isEnabled } from "@/lib/features"
import { formatMoney } from "@/lib/money"
import { singleParam } from "@/lib/utils"
import { ContactForm } from "./contact-form"

export const metadata: Metadata = { title: "Help and contact" }

type Question = { q: string; a: React.ReactNode; feature?: Feature }

const fee = FEE_POLICY.bounds.EUR
const FEE = `${FEE_POLICY.basisPoints / 100}% (at least ${formatMoney(fee.minimum)}, at most ${formatMoney(fee.maximum)})`
const hour = (h: number) => `${String(h).padStart(2, "0")}:00`

/** Answers come from the rules the app runs on (deadlines, pricing, the order steps), so they stay true. */
const SECTIONS: Array<{ title: string; questions: Question[] }> = [
  {
    title: "Gifts",
    questions: [
      {
        q: "When will my gift arrive?",
        a: `On the delivery date you pick, by ${hour(DELIVER_BY_LOCAL_HOUR)} Kosovo time. The date has to be at least a day ahead. The shop accepts the order within ${ACCEPT_WITHIN_HOURS} hours of payment, or by ${hour(ACCEPT_BY_LOCAL_HOUR)} on the delivery day if that's sooner. You can follow every step on the order's page.`,
      },
      {
        q: "Can I cancel a gift order?",
        a: "Yes, free of charge, until the shop accepts it: open the order and choose Cancel order. Once the shop has accepted, write to us below and support will sort it out.",
      },
      {
        q: "How do I know it was delivered?",
        a: `The shop adds a photo when they deliver, and you're notified. If something isn't right, tell us within ${CONFIRMATION_WINDOW_HOURS} hours of delivery.`,
      },
    ],
  },
  {
    title: "Bills",
    questions: [
      {
        q: "How is a bill paid?",
        a: "You pay us, and our team pays the provider for you. When it's done we add the provider's receipt number to the bill and let you know.",
        feature: "bills",
      },
    ],
  },
  {
    title: "Home services",
    questions: [
      {
        q: "Can I cancel a booking?",
        a: "Yes, until the job starts: open the booking and choose Cancel booking. You get your money back.",
        feature: "bookings",
      },
    ],
  },
  {
    title: "Payments and refunds",
    questions: [
      {
        q: "What does it cost?",
        a: `The price, plus a service fee of ${FEE}. The fee is shown on its own before you pay, never hidden in the price.`,
      },
      {
        q: "Where does a refund go?",
        a: "Always back to the way you paid. You're told once the payment provider confirms it. If it's held up, we keep trying and tell you.",
      },
    ],
  },
  {
    title: "Your account",
    questions: [
      {
        q: "I forgot my password",
        a: "There's no reset link yet. Write to us below from the email on your account, and we'll help you back in.",
      },
      {
        q: "I lost the phone with my authenticator app",
        a: "Sign in with one of the recovery codes you saved when you set up two-step sign-in. If you don't have them, write to us: once we've checked it's you, we can turn two-step sign-in off so you can set it up again.",
      },
      {
        q: "I want to sell on DiasporaConnect",
        a: (
          <>
            <Link href="/register?as=vendor" className="font-medium text-primary hover:underline">
              Register as a shop or service provider
            </Link>
            . We check every business before it appears to customers.
          </>
        ),
      },
    ],
  },
]

export default async function HelpPage({ searchParams }: { searchParams: Promise<{ ref?: string | string[]; topic?: string | string[] }> }) {
  const [user, params] = await Promise.all([getCurrentUser(), searchParams])
  const reference = singleParam(params.ref)?.slice(0, 64)
  const rawTopic = singleParam(params.topic)
  const topic = SUPPORT_TOPICS.includes(rawTopic as SupportTopic) ? (rawTopic as SupportTopic) : undefined
  const sections = SECTIONS.map((s) => ({ ...s, questions: s.questions.filter((q) => !q.feature || isEnabled(q.feature)) })).filter((s) => s.questions.length > 0)

  return (
    <div className="min-h-screen">
      <header className="container flex h-16 items-center justify-between">
        <Logo />
        <nav className="flex items-center gap-2">
          {user ? (
            <Button asChild>
              <Link href={homeFor(user.role)}>Back to the app</Link>
            </Button>
          ) : (
            <Button asChild variant="ghost">
              <Link href="/login">Sign in</Link>
            </Button>
          )}
        </nav>
      </header>

      <main className="container max-w-3xl pb-20 pt-8">
        <h1 className="text-3xl font-semibold tracking-tight">Help and contact</h1>
        <p className="mt-2 text-muted-foreground">Answers to common questions. If yours isn&apos;t here, write to us at the bottom of the page.</p>

        <div className="mt-10 space-y-10">
          {sections.map((section) => (
            <section key={section.title} aria-labelledby={`help-${section.title}`}>
              <h2 id={`help-${section.title}`} className="text-lg font-semibold">
                {section.title}
              </h2>
              <div className="mt-3 divide-y rounded-xl border bg-card">
                {section.questions.map((item) => (
                  <details key={item.q} className="group px-5 py-4">
                    <summary className="cursor-pointer list-none font-medium marker:hidden [&::-webkit-details-marker]:hidden">
                      <span className="mr-2 inline-block text-muted-foreground transition-transform group-open:rotate-90">›</span>
                      {item.q}
                    </summary>
                    <div className="mt-2 pl-5 text-sm leading-relaxed text-muted-foreground">{item.a}</div>
                  </details>
                ))}
              </div>
            </section>
          ))}
        </div>

        <section id="contact" aria-labelledby="contact-title" className="mt-14 scroll-mt-8">
          <h2 id="contact-title" className="text-lg font-semibold">
            Write to us
          </h2>
          <p className="mb-4 mt-1 text-sm text-muted-foreground">Tell us what happened. An order reference helps us find it fast.</p>
          <ContactForm signedInAs={user ? `${user.firstName} ${user.lastName} (${user.email})` : null} reference={reference} topic={topic} />
        </section>
      </main>
    </div>
  )
}
