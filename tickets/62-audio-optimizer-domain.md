# Ticket 62 — Audio Optimizer Domain (`audioOptimizer`)

## Domain & Seam
- **Seam:** `js/modules/audioOptimizer.js` + `js/modules/audioOptimizer.worker.js`
- **Tests (TDD):** `js/modules/audioOptimizer.test.mjs`
- **Style:** DDD (Value Objects: `AudioProfile`, `AudioChunk`, `OptimizationResult`; pure domain policies) + deep module with small public surface: `optimizeForStt(blob, opts)`.

## Requirements
1. **Zero-overhead skip (`shouldOptimizeBlob`):** Compact short audio (`webm/ogg/opus` under threshold) skips re-encoding.
2. **Client-side downmix & resample:** Decode audio and downmix/resample to speech-optimal `16kHz` Mono (target `64kbps` for Opus, or `16kHz Mono 16-bit WAV` fallback).
3. **Silence-aware chunking (`findBestSplitSample`, `planChunkBoundaries`):** Split long audio (>90s) at lowest-RMS-energy silence points within ±5s of target boundaries so words are never sliced mid-syllable.
4. **Off-main-thread Worker + Bounded Concurrency (`boundedMap`):** Encode chunks in `audioOptimizer.worker.js` with `WebCodecs AudioEncoder` (`opus` @ 64kbps) when available and `encodeWav16kMono` fallback, bounded to `Math.min(2, Math.max(1, Math.floor(hw / 2)))` to avoid overloading mobile/low-end devices.
5. **Graceful fallback:** On unsupported codecs or decode failure, return the original `Blob` as a single chunk (`optimized: false`) without losing user audio.
