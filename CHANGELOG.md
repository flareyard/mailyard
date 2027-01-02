# Changelog

What changed in each release of Mailyard, and what to know before updating or going back.

## 0.3.6

**Signing in**

- Emailed sign-in links work again. In a browser their button answered "Open the link again", and so did the pages that connect an app to Mailyard.
- Those pages are titled with your workspace's brand or Mailyard, no longer "Mailing preferences".

**Installing**

- The Public address setting can be left empty: links then use the address each request came in on.

**Web app**

- The sidebar shows the time Cloudflare resets your daily quota, instead of always midnight.

## 0.3.5

0.3.4 was prepared but never published.

**Sending**

- One press of Send is one email, even when something fails after it. A draft whose sending can't be confirmed goes back to its author with a note, instead of being tried again.
- Sends held back by the daily quota wait for as long as it takes, and sends that nothing was working on are picked up again.
- The undo countdown follows the mailbox's own clock.

**Receiving**

- Mail is kept through a database or storage outage and filed when it is over. Mailyard emails the owner when its database stops saving.
- Forwards, auto-replies and webhooks that were interrupted are finished, without being sent twice.
- Messages with unusually large headers are refused, and the mail parser is up to date.

**Webhooks**

- Deliveries that lost their retry job are found by the hourly check and sent. After three days without one they are marked failed, with an alert.

**Approvals, access and keys**

- An approval shows the whole email, and approves only the version that was read.
- Message logs follow mailbox access and are kept for less time.
- Live updates stop as soon as someone's access does.
- A locked-out owner can get back in, keys in use are never replaced, and a first deployment won't attach itself to another install's data.

**Moving mail**

- Importing a mailbox's export puts back its folders, labels, flags and drafts. Until now everything landed in the inbox, unread. Exports made before this version don't carry them.
- A Google Takeout file is filed by its Gmail labels.
- Exporting or importing very large messages takes much less memory.

**App**

- Notification settings, working push notifications, and a page for connected apps.
- Ending a session from another browser stops that browser's notifications.
- Larger touch targets on tablets.

**Updating from 0.3.3 or earlier**

- Three database migrations, `0055` to `0057`, go in before the new version. Flareyard does this in order.
- Three dead-letter queues get a reader: `mailyard-inbound-dlq`, `mailyard-email-events-dlq` and `mailyard-automation-triggers-dlq`. The Worker can also write to `mailyard-email-events`.
- The first hourly check closes sends that have been stuck in the queue for a long time as unconfirmed. It doesn't send them again.

**Going back**

- Going back to 0.3.3 or earlier isn't supported. Older versions don't know the new alert kinds, the new entries in a mailbox's schedule, or the follow-up work saved for inbound mail. Fix forward with a newer version.

## 0.3.3 (2026-10-21)

- Docs for people and agents in every install: `/docs`, Markdown pages, `/llms.txt`, `/llms-full.txt` and MCP docs resources.
- Requests that fail the API's schema answer 400 with a JSON reason instead of an empty body.
- The sign-in page's Docs link works.

## 0.3.2 (2026-10-21)

- Agents is its own section: agent mailboxes, each agent's page and the approval queue.

## 0.3.1 (2026-10-21)

- Fixes screens that crashed after the setup checklist. Agents have their own place in the main navigation.

## 0.3.0 (2026-10-20)

- Every section of the web app is live: Mail, Transactional, Domains, Analytics, Settings, Audience, Campaigns and Automations.
- Calendar invites with replies, AI summaries and drafted replies (when turned on), segments from a sentence, and trusted image senders.

## 0.2.0 (2026-10-19)

- Sign in with Flareyard, one-command self-deploy, MCP OAuth for agents, agent mailboxes, send guardrails and webhook filters.
