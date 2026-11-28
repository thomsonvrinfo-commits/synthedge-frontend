# SynthEdge patch batch — notes

Everything below was verified by build + automated tests (results at the bottom). **It has NOT been
clicked through in a real browser or on real devices** — use the manual test list before you deploy.

## 1. Apply it (Windows CMD)

```bat
:: 1) Extract this zip OVER your repo folder (overwrite when asked), then from the repo root:
cd C:\path\to\synthedge-frontend-main

:: 2) Remove files that were deleted (extracting a zip cannot delete things)
rmdir /s /q frontend\synthedge-frontend\src\lib\chart
rmdir /s /q frontend\synthedge-frontend\srsrc
git rm --cached workers\auth\.dev.vars

:: 3) Install + verify
npm ci
npm run typecheck
npm test
cd frontend\synthedge-frontend
npm ci
npm test
npm run build
cd ..\..

:: 4) DATABASE FIRST (migrations 0004 + 0005), then the Workers
npm run db:migrate:production
npm run deploy:production -w @synthedge/entities-worker
npm run deploy:production -w @synthedge/paynow-worker

:: 5) Frontend: commit + push as usual so Cloudflare Pages rebuilds
git add -A
git commit -m "Hardening, replay fixes, stats, mobile/device fixes"
git push
```

Order matters: run the migrations before deploying the entities Worker (it now writes `realized_r`
and `exit_reason`). Your local `workers\auth\.dev.vars` stays on disk; it is just no longer tracked.

## 2. External setup checklist
- [ ] Apply migrations `0004_trade_realized_r.sql` and `0005_account_deletion.sql`.
- [ ] **Confirm production `JWT_SECRET` is NOT the value in the old committed `.dev.vars`.** If unsure:
      `wrangler secret put JWT_SECRET` (every user is logged out once).
- [ ] Register your own Deriv app (https://api.deriv.com) and put its id in `workers/entities/wrangler.toml` → `DERIV_APP_ID`.
- [ ] Deploy the **Paynow Worker and the frontend together**: the checkout call now needs a login token.
- [ ] AI Coach: expired/free users now get HTTP 402; caps are 40 messages/hour and 200/day (edit in `handlers/ai.ts`).
- [ ] Privacy policy: account deletion keeps payment records (anonymised) for accounting — make sure the wording matches.
- [ ] Old trades have no saved lot size, so they stay out of Total P/L (the card now says so instead of showing $0.00).

## 3. What was fixed (by item number from our list)

| # | Item | Status | Where |
|---|------|--------|-------|
| 1 | "Not authenticated" on Replay | Fixed | `api/client.ts` (`authorizedFetch` refreshes the 15-min token and retries once); used by candle loader, AI stream, Paynow checkout |
| 2 | Hub cards show 0 trades | Fixed | Hub now shares the `["trades"]` cache (it used a separate key that was never refreshed), limit 1000, delete button now actually appears, "Remove N empty" cleanup |
| 3 | Drawings/positions move on timeframe switch | Fixed | `lib/objectTimeAnchor.js` rewritten: covers rectangles/trendlines/paths/positions/trade indexes, keeps width as a duration, no edge-snapping; replay trades re-anchored too; saved session drawings stored by time |
| 4 | Journal/Dashboard empty after Replay | Fixed | removed `initialData: []` everywhere (it hid loading and could skip the first fetch) |
| 5 / 12 | Journal numbers wrong | Fixed | `realized_r`, `exit_reason`, `lot_size` now saved (migration 0004 + Worker insert/update); new `lib/tradeMetrics.js`; win rate = wins/(wins+losses); Avg R and Expectancy use realized R; header stats follow the active tab; Total P/L shows "—" + reason instead of a fake $0.00 |
| 6 | Long decimals | Fixed | `lib/formatPrice.js` (symbol digits) on trade cards |
| 7 | EMA 28 missing / colours | Fixed | custom MAs were silently dropped by `buildIndicatorSeries`; new non-clashing colour palette, click the dot to change colour; replay now starts with 250 candles of warm-up so EMA 200/50 exist from the first frame (date-range loads fetch warm-up before your start date) |
| 8 | SL moved into profit then hit | Fixed | `lib/tradeStateEngine.js`: result from exit price, R vs the ORIGINAL stop (`initialSl`), Breakeven supported, chart colours follow the real result |
| 9 | Active trade can be dragged | Fixed | active: only SL/TP (and width) move; closed: read-only; enforced in the drag handler AND the sync effect |
| 10 | Volume only for forex | Fixed | `isForexSymbol()` whitelist; no more invented volume from candle range; row/toggle hidden elsewhere; forex preference preserved |
| 11 | Date axis missing | Fixed | the 24px axis strip is always reserved |
| 13 | Account settings / connected accounts | Partly | label "MT5/Exness" → "MT5". **Max daily trades / risk % / account size are still not enforced anywhere** (see section 4) |
| 14 | Device compatibility | Mostly | hover-only buttons reachable on touch; shortcuts ignore Ctrl/Cmd (Ctrl+R no longer picks a tool); trackpad zoom/pinch/pan; text ≥10–11px; bigger tap targets; narrow-screen overlays; `100dvh` + safe-area; real PWA icons + manifest + theme colour |
| 15 / 21 | Mobile logout | Fixed | bottom bar = 4 tabs + **More** sheet (Intelligence, Performance, Settings, Upgrade, theme, profile, **Log out** with confirm); Settings → Account also has Log out |
| 22 | Account deletion | Added | `POST /account/delete` (password or typed DELETE, rate-limited): wipes personal data, R2 uploads, MetaAPI accounts; anonymises the user; keeps payment records + tombstone |
| 23 | AI Coach cost | Fixed | server-side plan check (402) + hourly/daily caps |
| 24 | Committed `.dev.vars` | Fixed | now gitignored; `.dev.vars.example` added |
| 25 | Paynow | Fixed | initiate requires login + record ownership; webhook amount check fails closed |
| 26 | Deriv demo app id | Fixed | configurable `DERIV_APP_ID` |
| 27 | Dead code | Fixed | deleted `src/lib/chart/` (unused duplicate) and stray `srsrc/` |
| 28 | Bundle size | Fixed | heavy routes lazy-loaded: first-load JS 1,448 KB → 849 KB |
| 30 | Password hashing | Documented | 100k is the Workers cap; comment corrected |
| 31 | Safety net | Added | ErrorBoundary, 22 frontend tests, 7 Worker tests, GitHub Actions CI |

## 3b. Clean-UX pass (based on your phone screenshots)

**Needs you first:** the AI Coach screenshot showed `OpenAI 429 … no credits remaining` — your OpenAI balance is empty.
Top it up at platform.openai.com → Billing, or the Coach will keep failing. Users no longer see the raw provider text
(it is logged for you in the Worker logs); they get "The AI Coach is temporarily unavailable."

**Removed because the numbers were not real** (a trading journal must not show invented data):
- Dashboard "Discipline 18 / Journal 14 / Check-in 15" tiles and the "AI Profile %" ring — computed by formula (the journal streak was always 14), not from streaks. Also removed a `console.log` that printed your whole user object on every render.
- Intelligence: "Potential Monthly Improvement +$120" and "+$760 per month" (invented; hard-coded minimums of $120/$80), "Confidence 95%" (= 50 + number of trades), the default "Early Entries" leak (shown even when nothing was found), and the achievements "Maintain 1% Risk", "No Rule Violations", "30-Day Discipline Streak" (unlocked from missing data — the app does not measure risk per trade or rule adherence).
- The "AI Coach Report / AI-powered" labelling on the Insights page: those sections are rule-based calculations, not a model.

**Made shorter / cleaner**
- Dashboard on phones: greeting, a one-line daily check-in, calendar, equity curve, and a "More insights" link. The coach card, development score, session table, radar and DNA cards are desktop-only.
- Journal cards: result, P/L, **realized R** (a LOSS no longer shows "+5.56R"), symbol, direction, date. Entry/SL/TP only on larger screens; the always-on "Plan Followed" line is gone (a "Rule broken" tag shows only when there is one); the duplicate R is gone.
- Journal header: 4 KPI cards on phones (6 on desktop); the "Today's P/L" summary block is desktop-only. Trade detail stacks on phones (columns used to overlap) with readable prices; the auto-note "Backtest replay trade — P/L calculated…" is no longer written.
- Replay Hub / session cards: "Avg R" (realized) instead of planned "Avg RR"; P/L shows "—" when no lot size was recorded.
- Insights page: title + 3-4 numbers + summary open; the six deeper sections are collapsible on phones. Page and nav now say "Insights".
- Settings: tabs wrap so **Account** (with Log out / Delete account) is visible on a phone; no Save button on the Broker tab; subtitle removed.
- The floating AI button no longer sits on top of the bottom navigation.
- Trading Readiness card: compact on phones.

Left alone (needs a decision): Dashboard equity-curve card shows "+$0.97 / ↓99.9% this month" built from trades that have no lot size — it will read sensibly once new trades (which now save lot size) accumulate.

## 4. NOT done (needs a decision or a bigger change)
- **Enforcing Account Settings** (max daily trades, risk %, auto position sizing, automatic rule violations).
  "Per day" is ambiguous in replay; decide the rule first. Today Rule Violations only counts what you tag by hand.
- Moving the chart's mouse+touch code to Pointer Events (works today; separate paths).
- Timezone-aware "daily" grouping (profile has a `timezone` column that nothing uses yet).
- Saved replay sessions still store the replay position as a candle count (`visible_count`); the "recent candles" window moves over time.
- 5-column grids on 360px phones; service worker / offline mode.
- `analyticsEngine.computeAnalytics` is unused (dead) — left alone. `frontend/synthedge-frontend/base44/` legacy folder left in place (safe to delete).
- Replay still creates a session when the first position is placed (cleanup button added instead).
- 40 pre-existing ESLint "unused import" errors in the project (none added by this batch).
- One correction to my earlier review: the chart canvas **already** had `touch-action: none`.

## 5. Manual test list (10 minutes)
1. Replay, 1h: draw a rectangle + place a BUY; switch to 30m, 15m, back to 1h → both stay on the same candles.
2. Let a trade go active, then try to drag its body/entry → it must not move; SL/TP still drag.
3. Drag SL above entry (buy), let price hit it → card says **Win**, positive R.
4. Open Chart Settings on V75 → no Volume option; date/time axis visible at the bottom.
5. Add EMA 28 → it appears (orange/lime/etc.), EMA 200 visible from the start; click its dot to change colour.
6. Leave replay open 20+ min, switch timeframe → no "Not authenticated".
7. Journal: Avg R / Expectancy / Total P/L make sense; switch Quick Replay tab → header numbers change.
8. Replay Hub: cards show trade counts; delete icon visible on phone; "Remove N empty" works.
9. Phone: More → Log out works. Settings → Account → Delete account (use a throw-away account!).
10. Laptop trackpad: two-finger scroll zooms smoothly, swipe sideways pans, pinch zooms; Ctrl+R still reloads.

## 6. Test results
- Frontend: `vite build` OK; lint: no errors in touched files; 22 unit tests pass (3 files). The new engine tests FAIL on the original code (6/6 of the relevant ones) and pass on the patched code.
- Workers: type-check clean (auth, candles, entities, paynow, shared); 147 tests pass (auth 35, candles 10, entities 72 incl. 8 new, shared 30).
