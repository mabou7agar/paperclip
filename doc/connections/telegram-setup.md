# Telegram agent chat setup

Telegram lets you connect individual Paperclip agents to dedicated Telegram bots for full two-way work in direct messages, groups, and supergroup forum topics.

## Transport modes

Paperclip selects the Telegram update transport automatically from the instance's configured webhook origin (`PAPERCLIP_CHAT_WEBHOOK_PUBLIC_URL`, falling back to `PAPERCLIP_PUBLIC_URL`):

| Instance URL configuration | Transport selected | Behavior |
| --- | --- | --- |
| Public HTTPS URL on port `443`, `80`, `88`, or `8443` | `webhook` | Registers `setWebhook` with a per-endpoint `secret_token` and `allowed_updates`. Non-polling and sleep-safe for Cloud deployments. |
| Unset or local loopback (`http://localhost:...`, `http://127.0.0.1:...`) | `long_polling` | Clears any prior webhook via `deleteWebhook` and runs a lease-guarded `getUpdates` loop with durable post-admission offset persistence in `chat_sdk_state`. Works out of the box for local development and NAT self-hosted installs without a public tunnel. |
| Non-loopback HTTP or unsupported port (for example `:10000` or `:3100`) | Rejected (`422 chat_telegram_webhook_url_unsupported`) | Rejected before provider calls or secret writes so existing credentials remain intact. |

On first setup, Paperclip drops stale pre-existing updates (`drop_pending_updates=true`). On reconnect, Paperclip preserves queued updates (`drop_pending_updates=false`) so messages sent during an outage or URL rotation are not lost.

## Setup wizard (5 steps)

Opening **Apps → Telegram → Connect** launches the dedicated Telegram wizard (`ui/src/pages/apps/chat/telegram/TelegramSetup.tsx`):

1. **Choose agent** — select the Paperclip agent that owns this bot.
2. **Create bot & connect** — create a bot in `@BotFather` with `/newbot`, paste the HTTP API token (validated locally without echoing secrets), and connect. Paperclip verifies `getMe`, vaults the token, configures webhook or long-polling transport, and registers the bot command menu (`connect`, `task`, `status`, `new`, `close`).
3. **Bot avatar (optional)** — download the agent's 512×512 PNG avatar and upload it in `@BotFather` via `/setuserpic`.
4. **Connect your Telegram account** — open the deep link `https://t.me/<bot>?start=connect` (or send `/connect` in a DM). The wizard polls for the discovered Telegram account and offers a one-click **"This is my Telegram account"** confirmation.
5. **Try it (optional)** — open a DM with the bot and send a test message, or click **Finish setup** once your account is linked.

## Identity linking and team onboarding

- **Direct messages:** sending `/connect` or `/start connect` discovers the Telegram account without starting an agent task, issues a 15-minute single-use link to `/chat-identity/confirm?token=...`, and posts a DM confirmation once confirmed.
- **Shared groups:** sending `/connect` in a group **never** posts a personal confirmation link to the group. Instead, the bot replies with the private deep link `https://t.me/<bot>?start=connect`.
- **Inviting teammates:** the **Access** tab includes an **Invite people** dialog with copyable bot DM link and `/connect` instructions, plus **Approve** / **Revoke** management for discovered principals.

## Conversations, groups, and forum topics

- **Direct messages (`telegram:<chatId>`):** message the bot directly; use `/new`, `/status`, and `/close` to manage linear task generations.
- **Groups and supergroups (`telegram:<chatId>`):** Telegram's default privacy mode stays enabled. Add the bot to the group, enable the group under **Allowed Chats & Groups**, and address the agent with `/task@<bot> <request>` or by replying directly to a bot message.
- **Forum supergroup topics (`telegram:<chatId>:<topicId>`):** each forum topic binds cleanly to its own Paperclip task thread without cross-topic collisions.

## Two-way questions and approvals (Q01–Q11)

All Telegram inline-keyboard callback payloads use compact opaque `pcq:` tokens strictly within Telegram's 64-byte `callback_data` limit.

| Experience | Telegram behavior |
| --- | --- |
| Q01 / Q06 text & validated text | Native prompt card; user replies directly to the bot message (`reply_to_message`). Validation errors keep the question open with inline retry guidance. |
| Q02 short single-select (≤8 options) | Direct inline choice buttons; settles in place to the selected label. |
| Q03 long single-select (>8 options) | Paginated inline keyboard (6 options/page) with `‹ Prev` / `Next ›` controls persisted in `chat_sdk_state`. |
| Q04 multi-select | Stateful `☐` / `☑` toggle buttons + explicit submit button; empty required submissions send a callback alert without resolving. |
| Q05 single-select with `Other…` | Choice buttons plus an **Other…** button that prompts a direct reply (`reply_to_message`) captured as custom text. |
| Q07 confirmation | Native inline **Accept** / **Reject** buttons. When a rejection needs a reason, **Reject** asks for it in a reply. Governed confirmations retain the Paperclip review link. |
| Q08 checklist confirmation | Stateful `☐` / `☑` toggles with default selections, min/max bounds validation, and **Save checks** / **Reject**. |
| Q09 item verdicts | Published handoff card with exact **Review decisions in Paperclip** link (never silently omitted) and in-place settlement on resolution. |
| Q10 suggested tasks | Single-task **Create task** or multi-task `☐` / `☑` toggles + **Create selected** + **Dismiss**; settled card links created tasks. |
| Q11 connection intent | Authenticated **Review connection** link plus native **Not now** decline button that declines without granting access. |

| Several questions, or one question with an own answer that no other row covers | One message that steps through the questions, then a summary to submit (`question-wizard.ts`). |

### Answering questions in Telegram

Cards arrive in the agent's chat, or in the owner's direct message with the bot. Only a linked Paperclip member who may answer the card in Paperclip can answer it in Telegram.

- **One question** with buttons is answered directly: your tap is the answer. For "choose one or more", tick the choices and tap **Submit answer**. With **Other…**, or for a text-only question, your reply is the answer. There is no summary step.
- **Several questions** stay in one message. Tap an answer to move on. For "choose one or more", tick the choices and tap **Next**. **Back** returns to the question before, and optional questions have **Skip**.
- **Your own answer** on a step-by-step card: tap **Write my own answer**, then reply to the card's message. If the answer does not fit the question, the bot says why and you can reply again. Files and text that fills a whole Telegram message (4,096 characters) are not accepted.
- **Summary:** a step-by-step card ends with all your answers. Tap **Change** to correct one. On these cards nothing is saved as an answer until you tap the submit button, and then all answers are sent together.
- **Reject with a reason:** tap **Reject**, then reply to the bot's message with the reason. Nothing is decided until you send it.
- **In a group,** the first person to tap a step-by-step card answers it. Others can answer it in Paperclip.
- **Settled elsewhere:** if the card is answered, cancelled or replaced in Paperclip, the message shows that and its buttons are removed. Buttons also stop working after 7 days.

Every question and approval card also has **Open in Paperclip**. These cards can only be answered there:

- approvals for a tool action, a secret, a connection or project Git access;
- approvals for a required quality review, when a rejection needs a reason;
- approvals and checklists too long to show whole in one message. The message says it is shortened and has no decision buttons;
- approvals of a document, such as a plan;
- item reviews, interactive decision views, and suggested routines, bars, automations and dashboard changes;
- question cards that do not fit: more than 20 questions, more than 100 choices in one question or 300 in all, or a question or choices too long to show whole in one message. The message says when its text is shortened, and buttons or replies on an older card like this are refused.

## Code locations

- Backend Telegram modules: `server/src/services/chat-channels/telegram/` (`polling.ts`, `setup.ts`, `commands.ts`, `identity-links.ts`, `interactions.ts`, `interaction-cards.ts`, `question-wizard.ts`, `question-wizard-actions.ts`, `reject-reason.ts`, `maintenance.ts`, `credentials.ts`, `resources.ts`)
- Communication guidance: `server/src/services/chat-communication-guidance.ts`
- Frontend wizard & settings: `ui/src/pages/apps/chat/telegram/` (`TelegramSetup.tsx`, `TelegramIdentityStep.tsx`, `TelegramAvatarStep.tsx`, `setup-state.ts`) and `ui/src/pages/apps/chat/ChatEndpointDetail.tsx`
- Integration tests: `server/src/__tests__/chat-channels/telegram-*.integration.test.ts`
- Live Desktop Q01–Q11 qualification baseline: [`CHAT-QUESTION-COVERAGE.md`](./CHAT-QUESTION-COVERAGE.md#telegram-december-10-2026)
