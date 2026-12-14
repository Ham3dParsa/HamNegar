# Ticket 63 — Chunked STT Pipeline & Storage Settings

## Domain & Seam
- **Storage Seam:** `js/modules/storage.js` (`audioOptimize: true` in defaults & normalizer; target bitrate `64000` lives in `DEFAULT_AUDIO_PROFILE`)
- **Transcription Seam:** `js/modules/transcription.js` (`mergeChunkTranscripts`, `transcribeChunked`, adaptive concurrency)
- **Tests (TDD):** `js/modules/audioOptimizer.test.mjs`

## Requirements
1. **Ordered Merge (`mergeChunkTranscripts`):** Out-of-order async chunk completions MUST be placed at `results[chunk.index]` and merged strictly in `0..N-1` chronological order.
2. **Bounded STT Concurrency + 429 Backoff:** Process chunks with bounded concurrency (`2` default, dropping to `1` on HTTP `429`), respecting shared `AbortSignal`.
3. **Trap #3 & #6 Compliance:** Every chunk passes `blob.size < 800` before `fetch`; 401/403/404/429 chain fallback continues to work per chunk.
4. **Single Unified Polish & Quota:** Run `Polish` + `PersonalDictionary` once on the merged transcript and record one aggregated `Quota.record`.
