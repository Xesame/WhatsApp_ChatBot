# Real Estate Listings Intelligence

**Every primary-market listing posted in Egypt's developer and broker WhatsApp groups, turned into one clean, searchable, always-current database.**

_Last updated: 29 November 2026 · Status: core system and operator console built and tested; listings leave through exports into the owners' own app. The firm dashboard is built and tested but switched off; first live run with real groups is next._

---

## The problem

Egypt's primary real estate market runs on WhatsApp. Developers and brokers post new launches, price lists, payment plans and price changes in hundreds of groups, all day, in Arabic, English and Franco-Arabic, as text, flyers, screenshots and PDFs.

For a brokerage firm, that means:

- **Agents spend hours reading groups** instead of selling.
- **The same unit appears dozens of times**, posted by different brokers with slightly different numbers.
- **Prices change quietly**, in a reply under a post from last week, and nobody notices.
- **Nothing is searchable.** "3-bedroom apartments in New Cairo under 8 million, delivery 2028" can't be answered without scrolling.
- **Information disappears.** Messages get buried; units sell and nobody says so.

## The solution

A system that sits in those groups, reads every listing, and turns it into a structured database that firms can search, export and get alerts from.

Firms get **fresher and cleaner data than they could collect themselves**, without anyone reading a single group.

---

## Why it stands out

### 1. One unit, not fifty posts

When the same apartment is posted in ten groups by ten brokers, the system recognises it and keeps **one record**, linked to every post that mentioned it. Agents see the real supply, not the noise, and can see how widely a unit is being marketed.

### 2. Full price history and price changes

Every change in price or payment plan is recorded with its date and source. When a broker replies "the price is now 7 million" under an old post, the system **finds the unit that reply is about and updates it**, keeping the old price in the history. Firms can see which units dropped in price and when.

### 3. Knows what's sold and what's gone quiet

"Sold" replies mark the unit as sold. Listings nobody has posted for 45 days are automatically marked **stale**, and come back to life if they are posted again. The database reflects what is actually available today.

### 4. Reads flyers, price sheets and brochures, not just text

Most new launches arrive as a designed flyer, a screenshot of a price table or a PDF brochure. The system **reads the text and tables inside images and PDFs**, including Arabic, and turns every row of a price sheet into its own listing: one flyer with four unit types becomes four searchable units. Excel price lists are read directly. A caption the broker sends right after the flyer is read together with it, so nothing is split.

It is also economical: PDFs that contain real text are read for free, and only scanned pages go to the AI. Every image read is logged with its cost and time.

### 5. Built for how Egyptians actually write

Listings are messy: "٣٫٥ مليون", "مليون ونص", "3.5M", "من 120 ل 180 متر", "على 8 سنين ربع سنوي", Arabic and Western digits, Franco-Arabic, typos in project names. The system understands all of these. It already knows **17 cities and areas, 20 major developers and 57 projects, under 360 different spellings**, and it learns new ones.

### 6. Accuracy you can trust

- **The AI reads, the system calculates.** AI copies what the message says; all numbers, currencies, payment calculations and dates are worked out by tested code, so the AI cannot make arithmetic mistakes.
- **Nothing is invented.** Every value must actually appear in the original message. If the AI produces something that isn't there, it is thrown out and the listing is flagged.
- **Images get the same safeguards as text**: the AI first copies the text out of the image, then the same checks apply.
- **Every listing gets a confidence score** and plain-English reasons when something needs a human check ("no price stated", "project name unclear").
- **Accuracy is measured, not assumed.** A test set of real messages checks every field before any change to the AI or its instructions goes live.

### 7. Fits the way firms already work

Exports come out **exactly in the firm's existing Excel template** (the 26-column Primary Units sheet), ready to use. Prices are shown in **Egyptian pounds**; units priced in dollars are converted at a rate the operator sets, and marked as such.

### 8. Never misses a message

Messages are saved the moment they arrive, before any processing. If the AI is slow, down or out of quota, nothing is lost: listings wait and are processed later. If the system restarts, it catches up on its own. Old messages can be **re-processed at any time** with improved logic, without creating duplicates.

### 9. Privacy by design

- The people posting are **never identified**: no names, no phone numbers are stored. Each sender is reduced to an anonymous code.
- Phone numbers and e-mails inside messages are **removed before any text reaches an AI service**.
- Only groups the operator chooses are read; private chats are never stored.
- Built with Egypt's Personal Data Protection Law (Law 151 of 2020) in mind; a formal legal review is scheduled before onboarding paying firms.

### 10. Low running cost, no lock-in

- Runs on **free tiers of three independent AI providers** (Google Gemini first, then Groq, then OpenRouter), switching automatically if one is busy or down.
- Changing provider is a settings change, not a rebuild, so the business is never tied to one vendor's pricing.
- The whole system runs on **one small server**, with one database that holds everything and is easy to back up.
- **Improvements arrive by themselves**: a new version is tested automatically, tried on a separate test copy, and then installed on the server with a backup first. If it does not start properly, the server goes back to the old version and data on its own.

### 11. Run from a browser, no technical staff needed

The operator runs everything from a simple web console, without touching a server:

- **Connect the WhatsApp number** by scanning a QR code on screen.
- **Choose which groups to read** with a tick box, and mark each as a developer or broker group.
- **Check flagged listings side by side**: the original post or flyer on the left, the extracted listing on the right. Fix a field, approve, or throw it out, in a few seconds.
- **Every correction makes the system more accurate to test**: each reviewed listing automatically becomes a new item in the accuracy test set, so the more the operator reviews, the better the system is measured.
- **Teach it new names**: add a new project or a new spelling ("ميفيدا", "MV") and future posts using it are recognised; merge duplicates with one click.
- **Duplicate listings are cleaned up every night**: the system compares all listings again, merges the ones it is sure are the same unit (keeping the full price history of both), and lists near-matches for the operator to merge or dismiss with one click.
- **See the health of the business at a glance**: messages read per day, success rate, AI cost, listings waiting for review, and anything that failed, with a retry button.
- **Set the dollar rate and download the Excel** export from the same place.

Access is protected by a password login with attempt limits, and every sign-in and change is recorded in an audit log.

### Learns from every review

Every time the operator checks a flagged listing, the system gets smarter:

- **It remembers spellings.** If a broker writes a project name in a way the system did not recognise, one tick teaches it. The same spelling is understood in every later post, and other listings that were waiting only because of that name clear on their own.
- **One correction fixes a whole price list.** A price list with 25 units becomes 25 listings, and one correction in review fixes the project, developer and area of all of them (approving them too is one more tick). Units the list places on different floors or in different buildings stay separate listings.
- **It suggests instead of guessing.** A name that is only a rough match is not attached to the wrong project; the console shows "closest: X" and the operator confirms it once.
- **It learns what normal prices look like.** Once a few units of a project have been approved, a new listing priced far above or below the project's usual price per m² is held for a check.
- **It suggests who builds a new project.** When a post names a project the system does not know yet, it searches the web for it (Google's Gemini with Google Search, or another AI with web search when Gemini's free quota runs out; only the project name is sent, never the message) and shows "Gemini found on Google: ..." next to the developer and area, with links to the pages it found. An answer that did not come from a search is never shown. The operator confirms with one click, or adds the new name; nothing is filled in without a person's click.
- **It shows whether it is learning.** The console's Overview has a weekly table: how many new listings arrived, how many the system itself flagged for a check, how many the operator reviewed, and how many were right the first time. If the system is learning, flags and fixes go down week by week and right-first-time goes up.
- **It never overrides a person.** Listings the operator has already reviewed are left exactly as decided.

### Every payment plan, searchable

Developers rarely offer one payment plan: a single price list can offer five (0%, 10%, 15%, 20% or 30% down), each with its own installment. The system **copies every plan** from the post, and tested code turns them into numbers: down payment as a percent and an amount, installment amount, how often it is paid and for how many years, and the monthly equivalent of a quarterly payment (worked out by the system, never by the AI).

- **Firms see all the plans** on the listing page, each with "about X per month".
- **Firms can search by plan**: maximum down payment, minimum number of years, and maximum monthly payment. Filters set together must be met by one plan, so a unit that offers "5% down over 3 years" and "30% down over 10 years" is not shown for "10% down over 8 years or more".
- **The newest post wins**: when a broker reposts a unit with new plans, they replace the old ones, and if only the price changes the unit is flagged to check that the plans still fit.
- **The operator can correct them**: edit, add or remove a plan, or clear them all, in the same review screen.
- **Excel export**: the 26-column template is untouched; a second sheet lists every plan next to its unit.

### Cash prices that add up, or a question instead of a guess

A wrong cash price costs a broker the client's trust, so the system never takes one on faith. For every cash discount it reads three things separately: the price before the discount, the discount (percent or amount), and the price after it. When two are written it works out the third; when all three are written it checks that they add up (10,000,000 minus 15% must be 8,500,000, not 8,000,000). Installment plans are held to the same standard: the number of years and how often each payment falls due (monthly, quarterly, every six months, yearly) are read even when written in words ("تمن سنين", "every 3 months", "3 years and a half"). Anything missing, unclear or inconsistent is **not guessed**: the listing goes to the operator's review queue with a plain sentence saying exactly what to check. Spreadsheet price lists keep their percentages (Excel's hidden 0.15 is read as 15%). All of this is plain arithmetic in tested code, never the AI.

### 12. A dashboard firms can use, in Arabic or English (built, currently switched off)

_Today the system feeds its owners' own customer-facing app through exports (Excel, CSV, JSON), and the site is used only by the owner and one partner. The firm dashboard described here is fully built and tested but hidden by one setting (`FIRM_DASHBOARD`); switching it on brings it back exactly as described, with nothing rebuilt._

Each firm gets its own login and a dashboard built for brokers, with a clean, confident look of its own (a dark search banner, listing cards that lead with area, size, price and payment plan, and a true right-to-left Arabic version):

- **Search the whole market in seconds**: area, developer, project, unit type, bedrooms, size, price, delivery year, down payment, installment years, monthly payment, finishing, ready to move, and "price dropped". Type a project's name in Arabic or English, or its nickname, and it is found.
- **Every price in Egyptian pounds**, with **price per m²** to compare across projects; dollar listings are converted at the owner's rate.
- **A full page per listing**: all details, its price history, how many times it was reposted, and the original post and flyer.
- **Private notes** on any listing ("client Ahmed is interested"), seen only by the firm's own team.
- **Saved searches**, ready for instant alerts when the chat bot goes live.
- **Exports** of any search to the firm's Excel template or CSV.
- **Share cards**: one tap gives a clean summary for a client, as WhatsApp text or a ready-made image, with nothing that points back to the source groups.
- **Arabic or English**, chosen by each person; Arabic reads right to left, as it should.
- **The firm runs its own team**: its admin adds agents with a link sent on WhatsApp, and removes them in one click.

**Each firm is walled off from the others.** Listings are shared, but a firm can never see another firm's notes, searches or people; this is checked by automated tests on every part of the system. Firms never see who posted a listing, which group it came from, or the broker's contact details, so the service can't be bypassed.

**For the operator:** create a firm, set its user limit and contract dates, and see each firm's searches and exports for billing. Suspending a firm, or reaching its contract end date, cuts access instantly.

### 13. Built to be operated and trusted

- **More than 400 automated tests** check the system on every change, including complete runs through the console and the firm dashboard, and attempts to cross from one firm into another.
- A complete operator manual covers setup from zero, daily operations and what to do when something goes wrong.
- Every AI decision is logged (what was asked, what came back, cost and time), so any listing can be traced back to its source message.

---

## What firms will get (when the firm dashboard is switched on)

| For agents                                                                                             | For firm managers                                           |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| Search every live listing by city, project, developer, unit type, bedrooms, size, price, delivery year | One clean source instead of agents reading groups           |
| See price history and which units dropped in price                                                     | Excel exports in their own template                         |
| Save searches and get alerts on WhatsApp or Telegram when a matching unit appears or drops in price    | Usage per agent, per firm                                   |
| Ask the bot in plain Arabic or English: "شقة 3 غرف التجمع تحت 8 مليون"                                 | Private notes and saved searches that other firms can't see |

---

## Progress

| Stage                                   | What it delivers                                                                          | Status                                                                                 |
| --------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Foundation                              | Secure, documented base; market knowledge of cities, developers and projects              | ✅ Built and tested                                                                    |
| Capture                                 | Reads the chosen WhatsApp groups and never loses a message                                | ✅ Built and tested · live run waits for the dedicated number                          |
| Understanding listings                  | Turns text listings into structured data in the firm's template, with accuracy checks     | ✅ Built and tested · accuracy figures after the first real-message test set           |
| Flyers and PDFs                         | Reads images, price-sheet screenshots and PDF brochures                                   | ✅ Built and tested · accuracy figures after the first real-flyer test set             |
| One unit, price history, sold and stale | Duplicates merged, price changes tracked, sold and inactive units marked                  | ✅ Built and tested                                                                    |
| Operator console                        | Connect the number, choose groups, review flagged listings, from a browser                | ✅ Built and tested · pairing a real number waits for the dedicated number             |
| Firm dashboard                          | Multi-firm search, saved searches, exports, Arabic and English                            | ✅ Built and tested · switched off for now (one setting turns it on)                   |
| Chat bot and alerts                     | Ask in plain language on WhatsApp, Telegram backup, instant alerts                        | ⏭ Next                                                                                 |
| Server                                  | Own server PC with a test copy, automatic updates, nightly backups that are test-restored | ✅ Built and tested with a stand-in and the real app · not yet installed on the server |
| Launch                                  | Public address, second backup place, phone alerts, usage reports                          | Planned                                                                                |

**Honest status:** everything marked "Built and tested" works and is covered by automated tests. It has not yet run on live group traffic. That first live run, and published accuracy figures from a test set of real messages, are the next milestones.
