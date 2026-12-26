---
title: Phone app and notifications
summary: Follow the company from a phone, answer what waits for you, and get told when something needs you
---

Paperclip can be installed on a phone like an app. It opens on **For you**, which
shows, in this order:

1. **Waiting for you**: every question, decision and approval you can answer right
   there. Pick an answer and send it, or tap one button. A stuck task says what it
   waits for and what to do.
2. **Ask**: write to an agent. It opens your normal chat with that agent. **Ask** on
   a card adds the task to your question.
3. **Happening now**: who works on what.
4. **Waiting for anyone**: requests that name nobody. The first three show; tap
   **Show all** for the rest.
5. **Stuck**: tasks that cannot go on, and who has to act.
6. **Finished recently**.

A red button removes or deletes something. The number on **For you** counts the
requests that wait for you.

On a computer, open **For you** in the sidebar.

## Install the app

- **iPhone or iPad (iOS 16.4 or later):** open Paperclip in Safari, tap **Share**,
  then **Add to Home Screen**. Notifications only work from that icon, not in a
  Safari tab. This is an iOS rule.
- **Android:** open Paperclip in Chrome, open the menu, then **Install app** or
  **Add to Home screen**.

## Turn notifications on

Open the app, tap **Turn on notifications** on **For you**, and allow them. Do this
once on each device. **Settings > Profile > Notifications** lists your devices. You
can send a test to each one, or remove it there.

If you once tapped **Don't allow**, the app cannot ask again. Allow notifications
for Paperclip in the phone's settings.

## What you are told about

One notification per device for each request that starts to wait for you:

- a question or decision addressed to you;
- a question or decision for the company that names nobody. The company's owner gets
  it first; other members only when no owner can answer it;
- an approval, a budget stop included.

Nothing else: no progress, comments, failed runs or finished tasks. Those are on
the screen. You are not told about your own requests, viewers are never told, and a
person who cannot open the task is passed over.

A notification shows the task number and one line of the question. If the request is
about a password, key, login or access, it says only "A decision needs you" and the
task number.

## Set-up for whoever runs the server

Notifications are off until the server has its own key pair. The app says so.

1. Make the keys once. They identify your server to the phone makers' push services:

   ```sh
   pnpm --filter @paperclipai/server exec web-push generate-vapid-keys
   ```

2. Set these [environment variables](/deploy/environment-variables) and restart:

   | Variable | Value |
   | --- | --- |
   | `PAPERCLIP_WEB_PUSH_PUBLIC_KEY` | The public key |
   | `PAPERCLIP_WEB_PUSH_PRIVATE_KEY` | The private key. Keep it secret |
   | `PAPERCLIP_WEB_PUSH_SUBJECT` | `mailto:` and an address, or an `https:` page, where the push services can reach you |

3. The site must be served over HTTPS. The server must be able to reach
   `fcm.googleapis.com`, `web.push.apple.com`, `updates.push.services.mozilla.com`
   and `*.notify.windows.com` on port 443.

If the keys change, every device has to turn notifications on again.

## How it works

- A request and its pending notifications are saved in one database transaction. A
  worker sends them afterwards, so a restart loses nothing and a slow push service
  never holds up an agent.
- Each request and device pair is stored once. Membership, role and access to the
  task are checked when it is saved and again just before it is sent. An answered
  request is not sent.
- A failed send is tried up to 5 times over about 45 minutes. A device that the push
  service no longer knows is deleted.
- Only the push services above are ever contacted, without following redirects.
- Device addresses, keys and message text are never written to logs. The browser
  stores no Paperclip data for offline use.

## Limits

- An answered request's notification disappears when you open **For you**, or with
  the next notification. It cannot disappear by itself: phones do not allow silent
  messages.
- If the server stops in the middle of a send, the same notification may arrive again.
  It replaces the first one.
- A push service can delay or drop a message, for example in battery saving. **For
  you** is always complete.
- When the site's own login expires, for example behind Cloudflare Access,
  notifications still arrive and the app shows **Sign in again**.
- Signing out, or signing in as someone else, stops notifications on that device.
