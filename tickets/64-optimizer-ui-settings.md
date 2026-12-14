# Ticket 64 — Optimizer UI, Progress & Settings Sync

## Scope
- `index.html`, `js/app.js`, `js/modules/settingsModal.js`, `js/modules/version.js`, `CHANGELOG.md`

## Requirements
1. **Upload Limit:** Increase `MAX_AUDIO_BYTES` in `js/app.js` from `24MB` to `48MB` (since `AudioOptimizer` compresses & chunks before upload while bounding in-memory decode).
2. **Two-Phase Progress (`#stt-progress`):** Surface client-side compression progress (`در حال بهینه‌سازی صدا…`) and chunked transcription progress (`در حال تبدیل بخش X از Y…`).
3. **Settings Toggle:** Add `#toggle-audio-optimize` («بهینه‌سازی و فشرده‌سازی خودکار صدا (۶۴kbps)») in Settings modal, persisted via `Storage`.
4. **Release (`AGENTS.md §7`):** Bump `VERSION` to `0.7.0` and update `CHANGELOG.md`.
