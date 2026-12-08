# Yannis app demo videos: scheme of work

Draft, 2026-12-07.

## Purpose

A library of short screen-recorded videos showing every team how to use the app for its daily work.

- **Onboarding:** a new hire watches their role's playlist before their first shift.
- **Refreshers:** staff rewatch one video instead of asking a supervisor.
- **Leadership demo:** a short overview for the CEO, partners and new country teams (Ghana, Kenya, Zambia, Tanzania).

9 series, 66 videos, grouped by team, in recording order.

## Video style (same as the Restovia demo, `~/Desktop/restovia_end_to_end_demo.mp4`)

Every video in this plan is its own short MP4 (2 to 6 min), never one long video. Each one is built the same way:

1. **Title card** (3 s): series, video number, title, one line on what it covers, who it is for.
2. **Per part (2 to 4 parts):** a **chapter card** (5 s) saying "Part 1 of 3", the part's title, one sentence, and numbered step chips showing what is about to happen. Then the screen recording of that part.
3. **Caption pill** at the bottom of the screen for every step, saying what is happening and what to do ("Step 2: type your password"). No voice-over is needed.
4. **Visible cursor** with a click ring, real-time speed.
5. Field roles get a **phone-sized part** in a frame.
6. **End card** (4 s): the key rules in one sentence, and the next video to watch.

Format: 1440x810, 30 fps, silent, H.264.

**How they are made:** scripted, not hand-recorded. `scripts/demo-videos/` holds the recorder (Playwright + ffmpeg):
- `videos/<No.>.mjs` (e.g. `videos/01.mjs`): the storyboard for one video (parts, step chips, captions, clicks).
- `./start-demo-stack.sh`, then `node cards.mjs <id>`, `node record.mjs <id>`, `./build.sh <id>`.
- Output: one folder per video, `~/Desktop/yannis-demo-videos/<No.> <Title>/`, holding the video (`<No.> <Title>.mp4`) and a text file (`<No.> <Title>.txt`) explaining it: who it is for, length, what it covers, every on-screen step and the key points. The text file is generated from the storyboard, so it always matches the video.
- It records against the **local demo stack only** (local `yannis_demo` database, mock data shaped like prod's companies, branches, countries and products). It refuses any URL that is not localhost.
- Re-record one part after a UI change: `node record.mjs 01 2 && ./build.sh 01`.

## Recording rules

1. **Never record on live data.** Use a demo company with test orders, customers and staff. Real customer phone numbers must never appear on screen, even blurred (Lead Fortress).
2. **Record as the role you are teaching.** Log in with a demo account for that role so viewers see exactly their own menu and buttons.
3. **Phone first for field roles.** CS Closers, riders and 3PL staff: mobile view. Finance, accounting, HR and admin: desktop.
4. **One task per video, 2 to 6 minutes.** Longer means split it.
5. **Same structure every time:** what this is for (15 s), the task start to finish, common mistakes, where to get help.
6. **Plain English voice-over,** slow, with captions.
7. **Numbered 01, 02, 03… in recording order,** no team prefix: `05 Calling a customer`.
8. **Re-record when the screen changes.** Each video lists the pages it shows, so after a release we know which are out of date.

## Demo setup (before recording)

- A demo company with two countries (Nigeria NGN, Ghana GHS), two branches, its own order prefix.
- One demo login per role: Admin, Head of Marketing, Media Buyer, Head of CS, CS Closer, Head of Logistics, Stock Manager, 3PL Manager, 3PL Rider, Finance Officer, Accountant, HR Manager.
- Demo products with offers priced in both currencies, one live order form, stock in a warehouse and with one 3PL partner.
- About 30 demo orders across every status, plus cart orders, follow-up orders and one duplicate pair.

## Series 0: Getting started (all staff)

| No. | Video | Shows | Length |
|---|---|---|---|
| 01 | Signing in and putting Yannis on your phone | Sign in, onboarding prompt, home page, add to home screen | 3 min |
| 02 | Finding your way around | Menu, header, search, notifications, profile | 4 min |
| 03 | Switching branch, company and country | Switchers and what each changes | 3 min |
| 04 | Checking your attendance | My Profile > Attendance: the calendar, past months, what absences mean (there is no clock in/out: HR marks attendance) | 2 min |
| 05 | Asking for permission | `/admin/permission-requests` | 3 min |

## Series 1: How an order moves (all staff)

| No. | Video | Shows | Length |
|---|---|---|---|
| 06 | The life of an order | Every status, Unassigned to Cash Remitted, and who does each step (built with voice and screen switching) | 3 min |
| 07 | Funnel, offline, cart and follow-up orders | The kinds of order and where each lives (Head of CS); creates an offline order. Built 2026-12-07: Desktop 2:44, Mobile 1:23 | 3 min |
| 08 | Orders in other countries | Country switch, Ghana offline order, Check number on a foreign number. Built 2026-12-07 | 3 min |

Video 08 uses the YNS-116792 case (Ghana customer on a Nigerian form) as its example.

## Series 2: Customer Service (record first)

| No. | Video | Audience | Shows | Length |
|---|---|---|---|---|
| 09 | Your dashboard and your orders | Closer | `/admin`, My Orders, Leaderboard (closers cannot open `/admin/sales/queue`). Built 2026-12-07 | 2 min |
| 10 | Calling a customer | Closer | Call customer (copy number / call on my phone), Add comment, Schedule callback. Built 2026-12-07 | 4 min |
| 11 | Confirming an order | Closer, Head of CS | Checks before Confirm; "Check price": a price outside the offers needs the Head of CS's Price checked. Built 2026-12-07 | 4 min |
| 12 | Changing items or price | Closer, Head of CS | Custom quantity/price for approval (order blocked meanwhile), Withdraw request, Head of CS saves directly. Built 2026-12-07 | 4 min |
| 13 | Rescheduling and editing delivery details | Closer | Edit order details (address, landmark, notes), Reschedule delivery. Built 2026-12-07 | 3 min |
| 14 | Creating an offline order | Closer | `/admin/sales/offline-orders`: a referral typed in; lands Assigned to the creator. Other countries: video 08. Built 2026-12-07 | 4 min |
| 15 | Cart orders | Closer | `/admin/sales/cart-orders`: what a cart order is, call and confirm. Built 2026-12-07 | 4 min |
| 16 | Follow-up orders | Closer | `/admin/cs/follow-up` (rule-made, links to the original order), `/admin/sales/delivered-follow-up`. Built 2026-12-07 | 4 min |
| 17 | Duplicates | Closer | FLAGGED label, Compare with original, comment naming the original, never delete on a name. No merge: the queue's duplicates tab was removed (fbe66aac). Built 2026-12-07 | 5 min |
| 18 | Assigning and reassigning orders | Head of CS | Funnel Orders > Unassigned > Assign to Sales; Reassign from the order page. Built 2026-12-07 | 4 min |
| 19 | Team analysis and leaderboard | Head of CS | `/admin/sales/team`, `/admin/sales/leaderboard` (ranked by delivery rate). Built 2026-12-07 | 5 min |
| 20 | Approving price and item changes | Head of CS | Permission Requests: Pending, View, Approve/Reject with a reason. Built 2026-12-07 | 3 min |
| 21 | Message templates | Head of CS, Closer | Edit a template (@variables); send from the order's Customer Communication. Built 2026-12-07 | 2 min |

## Series 3: Marketing

| No. | Video | Audience | Shows | Length |
|---|---|---|---|---|
| 22 | Your marketing dashboard | Media Buyer | `/admin` dashboard: dates, CPA, true ROAS. Built 2026-12-07 | 4 min |
| 23 | Offers | Stock Manager, Media Buyer | Offers are stock-owned (`products.offers`): Stock Manager creates one, Media Buyer picks it on a form. Built 2026-12-07 | 5 min |
| 24 | Building an order form | Media Buyer | Form builder (offer, country, fields), View for the hosted link and embed codes. Built 2026-12-07 | 6 min |
| 25 | Your orders | Media Buyer | `/admin/marketing/orders`: tiles filter, masked phones, read-only order; mobile peek. Built 2026-12-07 | 4 min |
| 26 | Form analytics and failed submits | Media Buyer, Head of Marketing | Form analytics; Form failures report (needs `marketing.team.overview.view`). Built 2026-12-07 | 5 min |
| 27 | Ad spend and expenses | Media Buyer, Head of Marketing | Add Expense (one line per day), Head of Marketing approves from Pending Ads. Built 2026-12-07 | 3 min |
| 28 | Funding | MB, Head of Marketing | Request Funds, Approve & notify, Mark as received / Dispute. Built 2026-12-07 | 6 min |
| 29 | Leaderboard and team | Head of Marketing | Leaderboard (true ROAS), Team Analysis. Built 2026-12-07 | 4 min |
| 30 | Automation | Head of Marketing | `/admin/marketing/automation`. DROPPED (owner 2026-12-08): no SMS/email provider yet; make it once one is chosen | 4 min |

## Series 4: Logistics and inventory

| No. | Video | Audience | Shows | Length |
|---|---|---|---|---|
| 31 | Products and stock levels | Stock Manager | Inventory, movements, Our warehouses, Products. Built 2026-12-07 | 4 min |
| 32 | Receiving a shipment | Stock Manager | Receive shipment, Verify and receive (variance reason). Costs hidden from Stock Manager (fixed ₦0 display). Built 2026-12-07 | 4 min |
| 33 | Transferring stock | Stock Manager, 3PL Manager | Record transfer (Stock Manager: straight to Received); 3PL sees it. 3PL Managers cannot record transfers. Built 2026-12-07 | 4 min |
| 34 | Sending an order for delivery | Closer, Head of Logistics | CS owns delivery (rider-proxy): Assign for delivery, Mark delivered; Head of Logistics tracks Logistics Orders. Built 2026-12-07 | 4 min |
| 35 | Logistics partners and their performance | Head of Logistics | Logistics companies, Logistics Analysis (stock check). Built 2026-12-07 | 4 min |
| 36 | The stock-out report | Head of Logistics | `/admin/inventory/stock-out` (demo Stock Manager holds only Lagos, which has no deliveries). Returns moved to 37. Built 2026-12-07 | 3 min |
| 37 | 3PL portal: your orders | 3PL Manager | `/tpl/orders`: Dispatch, Confirm Departure, Delivered / Partial / Returned; Inventory > Returns: Sellable / Damaged. No rider portal (removed Jul 2026). Built 2026-12-07 | 4 min |
| 38 | 3PL portal: remitting cash | 3PL Manager | `/tpl/remit` delivery remittance with receipt. Stock-back form left out (see 39). Built 2026-12-07 | 3 min |
| 39 | Stock sent back by a partner | 3PL Manager, Head of Logistics | DROPPED (owner 2026-12-08): not in use; customer returns (Returned, Sellable/Damaged) are in 37. Nothing confirms a 3PL stock return since Apr 2026 (a46d49bd) | 3 min |

## Series 5: Finance

| No. | Video | Shows | Length |
|---|---|---|---|
| 40 | Finance overview and true profit | Finance dashboard (revenue, each cost, true profit), Finance overview (cash side). Built 2026-12-07 | 5 min |
| 41 | Cash remittance | Review a 3PL batch (receipt, Not received / Received), Awaiting remittance + Confirm Selection. Built 2026-12-07 | 5 min |
| 42 | Disbursements and marketing funding | Disbursements, funding reconciliation | 4 min |
| 43 | Expenses | Recording and reviewing expenses | 3 min |
| 44 | Money in more than one currency | Naira totals vs local currency | 4 min |

## Series 6: Accounting

| No. | Video | Shows | Length |
|---|---|---|---|
| 45 | Chart of accounts and opening balances | Accounts, mappings, opening balances | 5 min |
| 46 | Journal entries and the general ledger | New journal entry, general ledger | 5 min |
| 47 | Month-end reports | Trial balance, P&L, balance sheet, cash flow | 6 min |
| 48 | Bank reconciliation | Bank reconciliation | 4 min |
| 49 | Aging: who owes what | Aging. Fixed assets left out (owner 2026-12-08); budget vs actual left out (no create screen, actual is a rough split) | 4 min |
| 50 | Tax: the VAT return | VAT return. WHT certificates left out: they book every vendor against digital ad spend and double-count bills already in Expenses (needs the accountant) | 4 min |

## Series 7: HR and payroll

| No. | Video | Shows | Length |
|---|---|---|---|
| 51 | Adding staff | New user, import users, roles | 4 min |
| 52 | Staff onboarding documents | Onboarding, documents | 3 min |
| 53 | Attendance setup and reports | Config, report, one staff record | 4 min |
| 54 | Payroll setup | Role pay rules, product commissions, tax bands | 6 min |
| 55 | Running payroll | Generate, batch, payslips, payout | 6 min |
| 56 | Contractors | Contractors | 3 min |

## Series 8: Leadership and admin

| No. | Video | Shows | Length |
|---|---|---|---|
| 57 | The app tour | One order from form to remitted across all teams (leadership demo). Built 2026-12-08: about 3.5 min, kept short (owner 2026-12-08) | 4 min |
| 58 | Reading the CEO dashboard | Each strip, what it counts, comparing periods | 6 min |
| 59 | Reports and exports | Reports, export, revenue by source | 4 min |
| 60 | Importing data | Data, order and product import | 4 min |
| 61 | Companies, branches and countries | Branch groups, branches, currencies | 5 min |
| 62 | Order routing rules | CS routing, cart routing, follow-up config | 5 min |
| 63 | Duplicate rules | Settings > Duplicate rules (all off by default) | 3 min |
| 64 | Roles and permissions | Role templates | 4 min |
| 65 | Audit log | Who did what and when | 3 min |
| 66 | Notifications and broadcasts | Broadcast, automations, log | 3 min |

## Recording order

| Phase | Week | Series | Videos | Why |
|---|---|---|---|---|
| 1 | Week 1 | Getting started, How an order moves, Customer Service | 21 | Most staff, most costly mistakes |
| 2 | Week 2 | Marketing, Logistics and inventory | 18 | Feeds and fulfils every order |
| 3 | Week 3 | Finance, Accounting | 11 | Smaller teams, desktop only |
| 4 | Week 4 | HR and payroll, Leadership and admin | 16 | the app tour last, once other screens are final |

About 8 videos a day with one retake: each phase is 3 recording days plus 2 for editing and review.

## Review and sign-off

1. Recorder uploads the draft to the shared folder under its ID.
2. Head of that team checks the steps are right.
3. Engineering checks no real data is visible and screens match the current release.
4. PM marks it Published and adds it to the role's playlist.

## Open questions

- Who records and voices the videos: one person, or one per team?
- Where do the videos live (Google Drive, unlisted YouTube, or inside the app)?
- Do Ghana and East Africa teams need their own versions?
