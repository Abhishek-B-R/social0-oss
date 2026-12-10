# Social0 product gaps (December 2026)

How Social0 compares, as of today, with the tools its buyers also look at: Buffer, Hootsuite, Later, Publer, Postiz, Typefully and Ayrshare. The product facts come from the code on `main`, not from the marketing site. The competitor facts come from their pricing pages and from public reviews, and every row links its evidence.

## Verdict: a real product, with thin retention loops

Social0 is past MVP. Measured on what people pay a scheduler for, the core is complete. What is still thin is the set of habits that keep a paying user coming back each week.

**Why it is a real product**

- **Publishing:** 9 networks with official OAuth, including TikTok, YouTube, Bluesky and Threads. Typefully has neither TikTok nor YouTube.
- **Post types:** text, image, video, threads and carousels, with per-network settings such as TikTok privacy, YouTube title and tags, Reel cover, trial reels, collaborators, first comment and Pinterest board.
- **Scheduling:**
  - Calendar with drag to reschedule.
  - Weekly queue slots.
  - "Best time" suggestion based on the user's own results.
  - CSV and bulk media import.
  - Drafts, post again and duplicate.
- **Reliability:** per-platform status, retry, failure emails, user webhooks, guards against double posting, and token-health checks with reconnect prompts. Competitors' users complain most about posts that fail silently, and Social0 already handles that case.
- **Analytics and inbox:** live analytics and an inbox for comments and DMs. Both are still marked Experimental.
- **Teams:** admin, member, community and analyst roles.
- **Developers:** a self-serve REST API, CLI and MCP on every plan, including Free. Hootsuite offers MCP only on Enterprise. Ayrshare starts at $149/mo.
- **Pricing:** flat per plan, not per channel or per seat. This is the most common complaint about Buffer, Hootsuite and Publer.

**Why the retention loops are thin**

- **No reason to come back:** once the queue runs out, nothing brings the user back. Buffer and Publer remind people. Social0 sends lifecycle emails only in the first 4 days after signup.
- **No content reuse:** there is no library for saved hashtag sets or captions (Buffer, Hootsuite and Later have one). Evergreen recycling covers X only.
- **Agency workflow:** the Agency plan ($59.90) sells teams but has no approval step for content made by a teammate or client. Buffer Team, Later Growth, Hootsuite Advanced and Postiz all have one.
- **Instagram Stories:** there was no way to schedule them, although Instagram is the network most buyers care about and Buffer, Later and Publer all auto-publish Stories.
- **Analytics gaps:** Instagram and LinkedIn are still waiting on App Review, and there is no export and no report.

## Ranked gaps

Effort: S is under a day, M is 1 to 3 days, L is a week or more. Impact is on conversion (C) or retention (R).

### Must-have (blocks paying or retention)

| # | Feature | Why users need it (evidence) | Who has it | Effort | Impact | Status |
| - | ------- | ---------------------------- | ---------- | ------ | ------ | ------ |
| 1 | **"Queue running dry" reminder** | Users stop posting when the calendar empties, and then they churn. Buffer and Publer prompt users to refill. Social0's only nudges are the 4-day onboarding emails ([Buffer notifications](https://support.buffer.com/articles/enabling-notifications-in-the-web-version-of-buffer-kuKhKBU7c3)). | Buffer, Publer | S | R (high) | **Built in this PR** |
| 2 | **Instagram Stories scheduling** | Stories are a core Instagram format, and Later's reviews single out Stories reliability as the pain ([Later reviews](https://postplanify.com/later-reviews)). The Graph API supports `media_type=STORIES` ([Meta docs](https://developers.facebook.com/docs/instagram-platform/content-publishing/)). | Buffer, Later, Publer, Hootsuite | M | C + R | **Built in this PR** |
| 3 | **Saved captions and hashtag sets (library)** | Reusing beats rewriting. A hashtag manager is part of Buffer Essentials, and Hootsuite and Later sell a content library ([Buffer pricing](https://buffer.com/pricing), [Hootsuite plans](https://www.hootsuite.com/plans), [Later pricing](https://later.com/pricing/)). | Buffer, Hootsuite, Later, Postiz ("signatures") | M | R | **Built in this PR** |
| 4 | **Pricing copy that says auto-repost and auto-plug are X-only** | The plan cards sold "Auto-repost and auto-plug" without a limit, but both run on X only. Overselling a paid feature is what drives refund requests. | n/a (honesty) | S | C (trust) | **Built in this PR** |
| 5 | **Approval workflow (a contributor role whose posts wait for approval)** | Agencies can't publish client or junior content before it is approved ([Postiz approvals](https://docs.postiz.com/general/approvals), [Hootsuite plans](https://www.hootsuite.com/plans)). Agency is the higher-priced plan. | Buffer Team, Later Growth, Hootsuite Advanced, Postiz | M/L | C (Agency) | Left: needs an additive enum migration (`workspace_role` gets `contributor`) plus publish gating on every path. Next on the list. |
| 6 | **Instagram and LinkedIn analytics** | Instagram is the first network buyers check analytics for. | Everyone | L (App Review) | C + R | Left: blocked on Meta App Review and LinkedIn MDP. Flip `LIVE_PLATFORMS` when approved. |

### Should-have

| # | Feature | Why (evidence) | Who has it | Effort | Impact |
| - | ------- | -------------- | ---------- | ------ | ------ |
| 7 | UTM tagging of links in the composer | Lets users prove social ROI in Google Analytics ([Buffer pricing](https://buffer.com/pricing)). | Buffer, Hootsuite | S | R |
| 8 | Notes and labels (campaigns) on posts, with a filter in Posts and Calendar | Organizes campaigns and clients. Buffer offers 250 tags plus notes ([Buffer pricing](https://buffer.com/pricing)). | Buffer, Postiz, Hootsuite | M (stored in `posts.metadata`, no migration) | R |
| 9 | Evergreen recycling on every network, not just X | Keeps the calendar full with little effort ([Publer review](https://bloggingwizard.com/publer-review)). | Publer, Postiz | M | R |
| 10 | RSS to drafts or auto-post | Bloggers and newsletters share automatically ([Postiz pricing](https://postiz.com/pricing)). | Publer, Postiz, Hootsuite | M | R |
| 11 | Shareable preview link for a client to approve (no login) | Agencies send clients a link instead of screenshots ([Postiz approvals](https://docs.postiz.com/general/approvals)). | Postiz, Planable | M | C (Agency) |
| 12 | Inbox unread badge and new-comment email | Without a badge, nobody opens the inbox. FEATURES.md says "Unread badge is not shipped yet". | Buffer, Hootsuite, Later | M | R |
| 13 | Instagram Stories link sticker and Facebook Page Stories | Follow-ups to #2. Meta exposes Facebook Stories through `/photo_stories` and `/video_stories`. | Later, Publer | M | C |
| 14 | Analytics export (CSV) and a weekly email report | Agencies report to clients. | Hootsuite, Later, Buffer | M | R |

### Later

| # | Feature | Why (evidence) | Who has it | Effort | Impact |
| - | ------- | -------------- | ---------- | ------ | ------ |
| 15 | AI caption assistant in the composer | Expected at every tier ([Hootsuite plans](https://www.hootsuite.com/plans)). Needs a paid model API, so it would go behind a flag. MCP already lets users bring their own AI. | All except Ayrshare | M | C |
| 16 | Canva integration | Lets users go from design to schedule without downloading files ([Hootsuite plans](https://www.hootsuite.com/plans)). Needs a Canva developer app (account plus review). | Buffer, Hootsuite, Later | M | C |
| 17 | Mobile app with push alerts | Lets users capture posts on the go ([Later pricing](https://later.com/pricing/)). The responsive dashboard covers most of this already. | Buffer, Later, Hootsuite | L | R |
| 18 | Browser extension (share the current page into the composer) | | Buffer, Hootsuite | M | R |
| 19 | Link-in-bio page | Instagram and TikTok traffic needs a landing page ([Publer link in bio](https://publer.com/tools/link-in-bio)). | Later, Publer | M | C |
| 20 | Mastodon and Google Business Profile | These are the networks buyers ask for most after Social0's nine ([Buffer alternative page](../frontend/src/lib/content/alternatives.ts)). | Buffer, Publer, Postiz | M each | C |
| 21 | Image watermark on bulk uploads | | Publer | S/M | R |

## Where competitors lose users, and where Social0 can win

1. **Per-channel and per-seat pricing that climbs fast.** This is reported for Buffer ([NapoleonCat](https://napoleoncat.com/blog/buffer-pricing/)) and Hootsuite ("from about $250 to $350 in just one year", [Capterra](https://capterra.com/p/121701/HootSuite/reviews/)). Social0's flat 15 and 59-account plans already win here, so lead with that.
2. **Scheduled posts that fail silently.** Buffer has been criticised for having "no alert capability" ([Capterra](https://www.capterra.com/p/143492/Buffer/reviews/?page=3)), and Later and Publer have similar complaints. Social0 sends failure emails, has one-click retry, and guards against double posts. That is worth putting on the landing page.
3. **Expired connections that break the queue** (Later and Publer, [postplanify](https://postplanify.com/publer-reviews)). Social0 runs token-health checks and shows reconnect prompts.
4. **Approvals locked behind expensive tiers** (Hootsuite Advanced at $399). Shipping #5 on Agency at $59.90 would make it a clear selling point.
5. **Rich media that is unreliable** (Later Reels and Stories, [postplanify](https://postplanify.com/later-reviews)).

## Site and pricing copy that promised more than the product does

| Where | Claim | Reality | Fix |
| ----- | ----- | ------- | --- |
| Pricing cards (`PricingSection.tsx`) | "Auto-repost and auto-plug" | Both are X-only | **Fixed in this PR:** "Auto-repost and auto-plug on X" |
| Comparison table (`PricingComparisonTable.tsx`) | "Auto-repost / resurface: automatically repost evergreen content", and "(e.g. on X)" for auto-plug | X-only, not an example | **Fixed in this PR:** both rows say X only |
| `FEATURES.md` | "Billing: Stripe/Dodo checkout"; "`react-frontend/`" paths | Dodo only; the folder is `frontend/` | **Fixed in this PR** |
| Pricing "Analytics & inbox" row | Analytics with no qualifier | Instagram and LinkedIn analytics are hidden until App Review, and both pages are Experimental | Left as is: the alternatives page already says "Basic analytics and inbox". Add "(Experimental)" if this generates support tickets. |
| Free plan | "10 posts" | 10 **lifetime** posts. Buffer and Publer give 10 scheduled posts per channel at a time. | The copy is accurate. This is a conversion risk rather than an overpromise, so consider a monthly allowance. |
