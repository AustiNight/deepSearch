# Changelog

## Unreleased - 2026-12-11
### Added
- **Verification checkpoint.** Research agents no longer launch their own verification searches. After each round every agent's unconfirmed facts are pooled, looked for on the pages already fetched, and grouped once by subject. The Overseer model then judges whether searching for them is worth the cost (gate 1). If it says yes, the run pauses and a dialog shows what is verified, what is lacking, the Overseer's reasoning, the cost so far and an estimate for the round, with **Approve more** and **Stop — write report** and a countdown (gate 2). No answer when the countdown ends stops the run and writes the report. The countdown length is a setting (Verification Checkpoint, default 120 seconds).
- Every report with a checkpoint has a **Verification Checkpoints** section: the Overseer's judgement and reason, the user's decision or the timeout, costs, and the facts left unverified.
- The run cost panel counts long-context pricing (requests over 272K input tokens).

### Fixed
- **"PHASE 4 synthesis request — context_length_exceeded".** When the evidence is longer than the writing model accepts in one request, it is now split into parts, each part is condensed into evidence notes, and the report is written from all the notes. Nothing is truncated. A request the provider still refuses as too long is split and sent again. The report says when this happened.

## 0.0.0 - 2026-02-18
Version tag: v0.0.0

### Added
- Always-available **New Search** reset control that cancels in-flight runs and clears run state without clearing saved settings or API keys.
- Universal settings sync across devices via Cloudflare Access identity; **Save Configuration** syncs non-secret settings to the cloud and reports success/conflicts/errors.
- Transparency Map rendered as a full-width, normalized table with sticky headers and bullet-list cells for multi-value fields.
