---
name: marketing-campaign
description: Plan, produce, launch and measure a marketing campaign for any company, from goal and audience through channel plan, content calendar, creative briefs, approvals, launch tasks and a results report, using Paperclip tasks so every asset has an owner and a deadline.
key: paperclipai/optional/marketing/marketing-campaign
recommendedForRoles:
  - cmo
  - marketing
  - growth
  - content
  - creative-director
tags:
  - marketing
  - campaign
  - content-calendar
  - growth
  - social
  - ads
---

# Marketing Campaign

Run a campaign as a small project: one parent task for the campaign, one child task per asset or launch step, each with an owner. The method is the same for any company; brand, audience, budget and channels come from the company and the brief.

## When to use

- Someone asks for a campaign, a launch, a promotion, a seasonal push, or "more leads / sign-ups / sales".
- A product release needs coordinated announcements across channels (pair with `release-announcement` for the copy).
- A recurring content programme needs a plan (pair with the Content Machine team's `content-calendar` skill for the weekly cadence).

## Step 1: campaign brief (one page)

Write it in the parent task's `plan` document. Ask the requester only for what is missing, in one message:

- **Goal**: one measurable outcome and a target ("300 trial sign-ups in 30 days").
- **Audience**: who, the problem they have, where they spend time, the language(s) they read.
- **Offer and message**: what we offer, the one-sentence promise, proof points (only real ones), the call to action.
- **Channels**: owned (site, email, social accounts), earned (partners, PR, community) and paid (ads), with the budget for paid.
- **Dates**: launch date, campaign length, fixed moments (holidays, events).
- **Constraints**: brand guide, words to avoid, legal or platform rules, approval owner.
- **Measurement**: the tracking (UTM parameters, promo codes, landing page analytics) and where results are read.

Get the brief approved with a `request_confirmation` on the parent task before producing assets.

## Step 2: channel plan and calendar

For each channel, list the asset types, how many, the posting dates and the owner. Keep it as a table in the plan:

| Date | Channel | Asset | Message angle | Owner | Status |
|---|---|---|---|---|---|

Rules of thumb: one core message, adapted per channel (do not post the same file everywhere); lead with the hook in the first line or first three seconds; every asset has one call to action and a tracked link.

## Step 3: creative briefs and production

Create one child task per asset with a short brief: channel and format (size, length, aspect ratio), audience and angle, the copy or script outline, the call to action and link, the deadline, and the reviewer. Route by type:

- **Video** (reels, ads, demos): the Creative Director, following `marketing-video-production`.
- **Copy** (posts, emails, landing pages, ads): the content or marketing agent; use `simplified-english` or the company's language guide when it applies.
- **Design** (images, carousels, banners): the designer agent; use `design-critique` for review.
- **Landing page or tracking changes**: engineering, filed through `request-intake` if it is a product change.

Write copy in the audience's language and dialect. Localise, do not just translate: examples, currency, dates and holidays must fit the market.

## Step 4: review and approval

Each asset goes through: self-check against the brief, peer review, then the approval owner via a confirmation card with the asset link. Check facts (no invented prices, features, numbers or testimonials), brand and legal rules, platform rules (ad policies, music rights), accessibility (captions on video, alt text on images), and the tracked link.

## Step 5: launch

Create a launch checklist task with the exact publish times. Publish or schedule only with access the company granted (connections); never share passwords in tasks. After each publish, comment the live link on the asset task and set it `done`.

## Step 6: measure and report

- During the campaign: a short check-in at a fixed cadence (for example twice a week) with the numbers against target and one action ("move budget from channel A to B", "replace the weak hook").
- At the end: a results report in the parent task: target vs actual, results by channel and asset, cost per result for paid channels, what worked, what did not, and recommendations for next time. Save winning hooks, formats and audiences to the company's marketing notes so the next campaign starts from them.

## Don't

- Don't start producing before the brief is approved.
- Don't promise results; give targets and report honestly.
- Don't buy ads, send emails to lists, or post on accounts without the approval owner's confirmation.
- Don't use customer names, logos or quotes without their permission.
