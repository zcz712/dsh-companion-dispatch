# Changelog

## 1.1.0 — 2026-12-07

- Add an attachment cache page for outbound `.companion/outbox` files:
  - list cached entries and files with sizes and timestamps;
  - download individual files;
  - hard-delete one file, one entry, or all ended entries;
  - active delegations are protected from deletion;
  - clear-all requires typing `清空` in the page and a `clear-all` confirmation in the API.
- Add a per-profile cache index at `%DSH_PROFILE_DIR%\companion-dispatch\cache.json`; import old outboxes from `process.cwd()`, `workingDirectory.defaultDirectory`, `cacheImportRoots`, and each delegation's cwd.
- Add `cacheImportRoots` config (up to 20 absolute directories) for old outboxes outside the default roots.
- Automatic cleanup remains off; this release is manual-only.
- `answerTimeoutMs` / `maxAnswerChars` remain configurable via the loader row.
- Add `lib/cache.js`, cache unit tests and HTTP integration tests.

## 1.0.0 — 2026-12-06

- Initial public release: `consult` one-shot provider, `consult_thread` continuable local child, local inbox page, attachments, SSE, configurable timeout/answer limits.
