# Pitch deck (7 slides)

Served at https://payg.egpivo.dev/pitch (an interactive HTML version of the same slides: `apps/cloudflare/src/staging/landing/pitch.{html,css,js}`) and https://payg.egpivo.dev/payg-pitch-deck.pdf once payg-staging is deployed. This directory holds the source; the rendered files live where the Worker serves them from.

| File | What |
|---|---|
| `deck.html` | Deck source, 1920x1080 per slide, palette of `apps/cloudflare/src/staging/landing/landing.css` |
| `og-image.html` | Source of the 1200x630 Open Graph image |
| `assets/dashboard-public.png` | Screenshot of the public MOCK dashboard (payg.egpivo.dev/dashboard, 2026-12-31), used on slide 5 |
| `render.sh` | Renders `apps/cloudflare/src/staging/pitch/{payg-pitch-deck.pdf,slide-N.png}`, `icons/og-image.png` and `icons/favicon-16.png` (extracted from `favicon.ico`) with a headless Chromium |
| `previews/` | Screenshots of the landing page (desktop and mobile) for review; `previews/interactive/` holds every slide of the interactive `/pitch` on desktop and mobile, written by `PAYG_PITCH_SHOTS=$PWD/docs/submission/deck/previews/interactive node --import tsx --test apps/cloudflare/test/cf6w-pitch-browser.test.ts` |

After editing `deck.html`, run `./render.sh`, make the same text change in the HTML slides in `apps/cloudflare/src/staging/landing/pitch.html` (the smoke test checks the key facts and citations there), and run `npm run payg:cf-smoke` (the tests compare the served bytes with the committed files).

## Sources per slide

| Slide | Claim | Source |
|---|---|---|
| 1 | One-liner, tagline | Owner's wording; `README.md` |
| 2 | Four open questions; "we have not surveyed the whole market" | `docs/submission/README.md` "Problem" |
| 3 | Lifecycle, OCCUPIED, holds expire unpaid, 6 providers / 2 composite, depth two, UNKNOWN/STALE/PARTIAL, same payment after a crash | `docs/submission/README.md` "Solution", `docs/submission/evidence-map.md` |
| 4 | 11 tools (7 read, 4 lifecycle), policy, GuardedSigner, journal, `POST /rentals/:id/activate` and 402, GoPlausible with sponsored fees, MOCK-only Workers port | `docs/submission/dorahacks-fields.md` "Technical architecture", `docs/submission/README.md` "x402 endpoint", `docs/operations/cf6w-workers-deploy.md` |
| 5 | TestNet tx `5EZLVJU5…7LWQ`, round 70587431, 0.05 TestNet USDC, PR #45, fee sponsored; "not yet" list | `README.md` "Verified on Algorand TestNet", `docs/submission/README.md` "What we do not claim" |
| 5 | 1,032 tests passed, 0 failed, 1 skipped | GitHub Actions CI on main, commit 68dd6b9, run 53072557470 (2027-01-01), `npm test` summary: tests 1033, pass 1032, fail 0, skipped 1 (the skipped test needs the real claude and codex CLIs). The earlier "1,028 on 2026-12-31" was a local run; the main CI run that day (52976553661, commit 51336f2) failed at the Playwright install step and never ran `npm test`, so that number was dropped |
| 5 | Algorand TestNet Transaction ID link | https://lora.algokit.io/testnet/transaction/5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ (checked 2027-01-01: renders the asset transfer, round 70587431; the TestNet indexer returns amount 50000 of asset 10458941, fee 0) |
| 3 | MOCK labels on composite rentals and failure/recovery | `docs/submission/README.md` "What we do not claim": recursive packages, recovery and refunds ran in MOCK only |
| 4 | Lifecycle Reserve, Authorize, Activate, Use, Release mapped to reserve, pay, activate, use, release; MOCK and TestNet payment paths | `docs/submission/dorahacks-fields.md` "Technical architecture"; Authorize is the pay step (policy check, then x402 payment authorization and settlement) |
| 6 | Initial customer hypothesis | Owner's hypothesis, labelled as such on the slide; not validated with customers |
| 6 | $3–5 trillion global agentic commerce by 2030, up to $1 trillion US B2C | McKinsey, "The agentic commerce opportunity", October 2025, https://www.mckinsey.com/capabilities/quantumblack/our-insights/the-agentic-commerce-opportunity-how-ai-agents-are-ushering-in-a-new-era-for-consumers-and-merchants |
| 6 | 90% of B2B buying AI-agent intermediated by 2028, over $15 trillion | Gartner press release, 21 October 2025, https://www.gartner.com/en/newsroom/press-releases/2025-10-21-gartner-unveils-top-predictions-for-it-organizations-and-users-in-2026-and-beyond |
| 6 | x402 Foundation under the Linux Foundation | Linux Foundation press release, 14 July 2026, https://www.linuxfoundation.org/press/linux-foundation-announces-operational-launch-of-x402-foundation-to-standardize-internet-native-payments-for-ai-agents-and-applications; Coinbase and Cloudflare announcement, 23 September 2025, https://blog.cloudflare.com/x402 |
| 7 | Founder background | https://egpivo.dev/about (public); the title "AI Engineer & Quantitative Researcher" is the owner's wording (2027-01-01); earlier protocol: https://github.com/egpivo/payg-service-contracts |
| 7 | Solana integration planned, not started; no Solana code, no Devnet deployment | Owner's plan; the repository contains no Solana code |

PAYG's own segment (time-bound, exclusive, composed rentals) is deliberately not sized.
