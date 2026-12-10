# Cloudflare Access Deployment Notes

## Purpose
This project is intended to be served at `https://deepsearches.app` (GitHub Pages behind Cloudflare Access). These notes capture the expected Access setup.

## Cloudflare Zero Trust App Expectations
- Create a Zero Trust Access application for `https://deepsearches.app`.
- Authentication method: One-time PIN via email.
- Policy: email allowlist (no public access).

## Access Management
The in-app allowlist editor and the Worker endpoint `/api/access/allowlist` were removed (2026-12-10). Access is managed at https://access.aulson.pro. The Worker holds no Cloudflare API token and does not read or write Access policies.

## Required Worker Bindings
- KV binding: `SETTINGS_KV`
- CORS: ensure the UI origin is included in `ALLOWED_ORIGINS`.

## Headers Guidance (Caching + CSP Compatibility)
If Cloudflare is fronting GitHub Pages, configure headers in Cloudflare (or via a Worker/Pages custom headers if you add one later). Suggested guidance:
- HTML: `Cache-Control: no-cache` or short `max-age` to ensure Access/login changes propagate quickly.
- Static assets (hashed build output): `Cache-Control: public, max-age=31536000, immutable`.
- If you enforce a CSP, ensure it allows Cloudflare Access resources. At minimum, allow `https://*.cloudflareaccess.com` for the directives your Access login flow needs (commonly `script-src`, `connect-src`, and `frame-src`). Verify the exact directives in Cloudflare's Access docs before locking this down.
