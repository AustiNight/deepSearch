# Changelog

## Unreleased - 2026-12-11
### Added
- **Verification checkpoint.** Research agents no longer launch their own verification searches. After each round every agent's unconfirmed facts are pooled, looked for on the pages already fetched, and grouped once by subject. The Overseer model then judges whether searching for them is worth the cost (gate 1). If it says yes, the run pauses and a dialog shows what is verified, what is lacking, the Overseer's reasoning, the cost so far and an estimate for the round, with **Approve more** and **Stop — write report** and a countdown (gate 2). No answer when the countdown ends stops the run and writes the report. The countdown length is a setting (Verification Checkpoint, default 120 seconds).
- Every report with a checkpoint has a **Verification Checkpoints** section: the Overseer's judgement and reason, the user's decision or the timeout, costs, and the facts left unverified.
- The run cost panel counts long-context pricing (requests over 272K input tokens).
- **"Always ask me" setting** (Settings, Verification Checkpoint, next to the countdown; off by default). When on, the checkpoint dialog is shown even when the Overseer says another round is not worth it, with its reasoning, the searches, the cost estimate, the same two buttons and the countdown. When off, an Overseer "no" goes straight to the report as before.
- **BLS key support.** When the Worker secret `BLS_API_KEY` is set, Bureau of Labor Statistics requests go to the v2 API with the key and the whole series is fetched, 20 years per request. BLS sometimes answers HTTP 429 (requests per second) to Cloudflare's shared addresses even with the key; keyed requests are sent again for up to about a minute. Without the secret, requests go without a key as before, and the progress log and the settings panel say that BLS may refuse them and returns only the latest 3 years.

### Fixed
- **"PHASE 4 synthesis request — context_length_exceeded".** When the evidence is longer than the writing model accepts in one request, it is now split into parts, each part is condensed into evidence notes, and the report is written from all the notes. Nothing is truncated. A request the provider still refuses as too long is split and sent again. The report says when this happened.
- **Red-team critique and the same limit.** When the findings are longer than the critic's model accepts in one request, they are split at finding and paragraph boundaries, each part is critiqued, and the part critiques are combined. Nothing is truncated. The progress log states the input size on every run, and the report gets a "How The Red Team Read The Findings" section when parts were used.
- Counts read correctly in the singular ("1 search", not "1 searches") in the checkpoint dialog, the progress log and the report.
- The "Playwright Tests" workflow is pinned to Node 22; on Node 26 its browser install never finished.

## 0.0.0 - 2026-02-18
Version tag: v0.0.0

### Added
- Always-available **New Search** reset control that cancels in-flight runs and clears run state without clearing saved settings or API keys.
- Universal settings sync across devices via Cloudflare Access identity; **Save Configuration** syncs non-secret settings to the cloud and reports success/conflicts/errors.
- Transparency Map rendered as a full-width, normalized table with sticky headers and bullet-list cells for multi-value fields.
