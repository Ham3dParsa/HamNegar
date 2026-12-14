// Module: audioOptimizer
// Interface: optimizeForStt(blob, opts) -> { chunks, optimized, skippedReason, originalBytes, optimizedBytes, compressionRatio, durationSec, format }
// Pure domain exports (TDD/DDD): DEFAULT_AUDIO_PROFILE, shouldOptimizeBlob, findBestSplitSample,
//   planChunkBoundaries, encodeWav16kMono, boundedMap, mergeChunkTranscripts.
// Depth: hides AudioContext decoding, 16kHz mono downmix, silence-aware chunking,
//   Web Worker off-thread encoding (WebCodecs Opus @ targetBitrate with 16kHz WAV fallback),
//   and bounded concurrency without blocking the UI thread.

export const DEFAULT_AUDIO_PROFILE = Object.freeze({
  sampleRate: 16000,
  channels: 1,
  targetBitrate: 64000,
  chunkTargetSec: 90,
  silenceWindowSec: 5,
  minChunkSec: 15,
  maxDirectBytes: 3 * 1024 * 1024, // <= 3MB compact opus/webm under chunkTargetSec skips re-encode
  maxDecodeInputBytes: 48 * 1024 * 1024, // prevent tab OOM on huge files
  maxDecodeDurationSec: 20 * 60, // 20 min max in-memory decode (~<=460MB Float32 peak)
});

const MIN_AUDIO_BYTES = 800;

export function shouldOptimizeBlob(meta = {}, profile = DEFAULT_AUDIO_PROFILE) {
  const size = Number(meta.size) || 0;
  if (size < MIN_AUDIO_BYTES) return false;
  if (profile.maxDecodeInputBytes && size > profile.maxDecodeInputBytes) return false;
  const type = String(meta.type || '').toLowerCase();
  const durationSec = (Number(meta.durationMs) || 0) / 1000;
  const isCompactOpus = /webm|ogg|opus/.test(type);

  // Long recordings (> chunkTargetSec) always benefit from silence-aware chunking
  if (durationSec > profile.chunkTargetSec) return true;

  // Uncompressed or high-bitrate formats (wav, mp3, flac, aac, m4a) or large blobs
  if (!isCompactOpus && size > 120 * 1024) return true;
  if (size > profile.maxDirectBytes) return true;

  // Compact opus with high effective bitrate (> ~96kbps)
  if (isCompactOpus && durationSec > 5) {
    const effectiveBps = (size * 8) / durationSec;
    if (effectiveBps > 96_000) return true;
  }

  return false;
}

export function findBestSplitSample(pcm, sampleRate, targetSample, windowSamples) {
  const len = pcm.length;
  const minS = Math.max(0, Math.floor(targetSample - windowSamples));
  const maxS = Math.min(len, Math.floor(targetSample + windowSamples));
  if (maxS <= minS) return Math.min(len, Math.max(0, Math.floor(targetSample)));

  const frameLen = Math.max(1, Math.floor(sampleRate * 0.04)); // 40ms RMS window
  const hop = Math.max(1, Math.floor(frameLen / 2));
  let bestPos = Math.floor(targetSample);
  let bestEnergy = Infinity;

  for (let start = minS; start + frameLen <= maxS; start += hop) {
    let sumSq = 0;
    for (let i = start; i < start + frameLen; i++) {
      const v = pcm[i];
      sumSq += v * v;
    }
    const rms = sumSq / frameLen;
    if (rms < bestEnergy) {
      bestEnergy = rms;
      bestPos = start + Math.floor(frameLen / 2);
    }
  }
  return bestPos;
}

export function planChunkBoundaries(pcm, sampleRate, profile = DEFAULT_AUDIO_PROFILE) {
  const totalSamples = pcm.length;
  if (totalSamples === 0) return [];
  const targetSamples = Math.max(1, Math.floor(profile.chunkTargetSec * sampleRate));
  const windowSamples = Math.max(0, Math.floor(profile.silenceWindowSec * sampleRate));
  const minSamples = Math.max(1, Math.floor(profile.minChunkSec * sampleRate));

  if (totalSamples <= targetSamples + minSamples) {
    return [{
      index: 0,
      startSample: 0,
      endSample: totalSamples,
      startSec: 0,
      endSec: +(totalSamples / sampleRate).toFixed(2),
    }];
  }

  const chunks = [];
  let cursor = 0;
  let index = 0;

  while (cursor < totalSamples) {
    const remaining = totalSamples - cursor;
    if (remaining <= targetSamples + minSamples) {
      chunks.push({
        index,
        startSample: cursor,
        endSample: totalSamples,
        startSec: +(cursor / sampleRate).toFixed(2),
        endSec: +(totalSamples / sampleRate).toFixed(2),
      });
      break;
    }
    const rawTarget = cursor + targetSamples;
    let split = findBestSplitSample(pcm, sampleRate, rawTarget, windowSamples);
    if (split - cursor < minSamples) split = Math.min(totalSamples, cursor + minSamples);
    if (totalSamples - split < minSamples) split = totalSamples;

    chunks.push({
      index,
      startSample: cursor,
      endSample: split,
      startSec: +(cursor / sampleRate).toFixed(2),
      endSec: +(split / sampleRate).toFixed(2),
    });
    cursor = split;
    index++;
  }
  return chunks;
}

export function encodeWav16kMono(pcm, sampleRate = 16000) {
  const numSamples = pcm.length;
  const dataBytes = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const out = new Uint8Array(buf);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }
  return out;
}

export async function boundedMap(items, concurrency, fn, signal) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, list.length));
  const results = new Array(list.length);
  let nextIdx = 0;

  const throwIfAborted = () => {
    if (signal?.aborted) {
      throw Object.assign(new Error('لغو شد'), { name: 'AbortError', aborted: true });
    }
  };

  const worker = async () => {
    while (true) {
      throwIfAborted();
      const idx = nextIdx++;
      if (idx >= list.length) return;
      results[idx] = await fn(list[idx], idx);
    }
  };

  const workers = Array.from({ length: limit }, () => worker());
  await Promise.all(workers);
  throwIfAborted();
  return results;
}

export function mergeChunkTranscripts(orderedTexts) {
  if (!Array.isArray(orderedTexts) || orderedTexts.length === 0) return '';
  return orderedTexts
    .map((t) => String(t || '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function probeBlobDurationSec(blob, timeoutMs = 1500) {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    let url = '';
    const audio = document.createElement('audio');
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      audio.onloadedmetadata = null;
      audio.onerror = null;
      try { audio.removeAttribute('src'); audio.load(); } catch {}
      if (url) { try { URL.revokeObjectURL(url); } catch {} }
      resolve(val);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => {
      const d = Number(audio.duration);
      done(Number.isFinite(d) && d > 0 ? d : null);
    };
    audio.onerror = () => done(null);
    try {
      url = URL.createObjectURL(blob);
      audio.src = url;
    } catch {
      done(null);
    }
  });
}

async function decodeToMono16k(blob, targetRate, maxDurationSec, signal) {
  if (signal?.aborted) throw Object.assign(new Error('لغو شد'), { name: 'AbortError', aborted: true });
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!AudioCtx || !OfflineCtx) throw new Error('Web Audio API unavailable');

  if (maxDurationSec) {
    const probed = await probeBlobDurationSec(blob);
    // Unknown duration is unsafe to decode blindly: a low-bitrate file can still expand to
    // hundreds of MB of Float32 PCM before the post-decode check can fire.
    if (probed != null && probed > maxDurationSec) throw new Error('duration-exceeds-decode-cap');
    if (probed == null && blob.size > 4 * 1024 * 1024) throw new Error('duration-exceeds-decode-cap');
  }
  if (signal?.aborted) throw Object.assign(new Error('لغو شد'), { name: 'AbortError', aborted: true });

  let ab = await blob.arrayBuffer();
  if (signal?.aborted) throw Object.assign(new Error('لغو شد'), { name: 'AbortError', aborted: true });

  const ctx = new AudioCtx();
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(ab);
  } finally {
    ab = null;
    try { await ctx.close(); } catch {}
  }
  if (signal?.aborted) throw Object.assign(new Error('لغو شد'), { name: 'AbortError', aborted: true });

  const durationSec = decoded.duration || (decoded.length / decoded.sampleRate);
  if (maxDurationSec && durationSec > maxDurationSec) {
    decoded = null;
    throw new Error('duration-exceeds-decode-cap');
  }
  const outLength = Math.max(1, Math.ceil(durationSec * targetRate));
  const offline = new OfflineCtx(1, outLength, targetRate);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start(0);
  const rendered = await offline.startRendering();
  decoded = null;
  return {
    pcm: rendered.getChannelData(0),
    sampleRate: targetRate,
    durationSec,
  };
}

function encodeChunkWithWorker(pcmSlice, sampleRate, targetBitrate, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('لغو شد'), { name: 'AbortError', aborted: true }));
      return;
    }
    if (typeof Worker === 'undefined') {
      const wavBytes = encodeWav16kMono(pcmSlice, sampleRate);
      resolve({ bytes: wavBytes.buffer, mimeType: 'audio/wav', format: 'wav-16k-mono' });
      return;
    }
    let worker;
    try {
      worker = new Worker(new URL('./audioOptimizer.worker.js', import.meta.url), { type: 'module' });
    } catch {
      const wavBytes = encodeWav16kMono(pcmSlice, sampleRate);
      resolve({ bytes: wavBytes.buffer, mimeType: 'audio/wav', format: 'wav-16k-mono' });
      return;
    }

    const copy = new Float32Array(pcmSlice);
    const cleanup = () => {
      try { worker.terminate(); } catch {}
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(Object.assign(new Error('لغو شد'), { name: 'AbortError', aborted: true }));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    worker.onmessage = (e) => {
      const msg = e.data || {};
      cleanup();
      if (msg.ok && msg.bytes) {
        resolve({ bytes: msg.bytes, mimeType: msg.mimeType || 'audio/wav', format: msg.format || 'wav-16k-mono' });
      } else {
        const wavBytes = encodeWav16kMono(pcmSlice, sampleRate);
        resolve({ bytes: wavBytes.buffer, mimeType: 'audio/wav', format: 'wav-16k-mono' });
      }
    };
    worker.onerror = () => {
      cleanup();
      const wavBytes = encodeWav16kMono(pcmSlice, sampleRate);
      resolve({ bytes: wavBytes.buffer, mimeType: 'audio/wav', format: 'wav-16k-mono' });
    };

    worker.postMessage({ pcm: copy, sampleRate, targetBitrate }, [copy.buffer]);
  });
}

export const AudioOptimizer = {
  async optimizeForStt(blob, opts = {}) {
    const profile = {
      ...DEFAULT_AUDIO_PROFILE,
      ...(opts.targetBitrate ? { targetBitrate: opts.targetBitrate } : {}),
      ...(opts.chunkTargetSec ? { chunkTargetSec: opts.chunkTargetSec } : {}),
    };
    const originalBytes = blob?.size || 0;
    const durationMs = Number(opts.durationMs) || 0;
    const signal = opts.signal;
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;

    if (!blob || !shouldOptimizeBlob({ size: originalBytes, type: blob.type, durationMs }, profile)) {
      return {
        chunks: [{ index: 0, blob, startSec: 0, endSec: +(durationMs / 1000).toFixed(2), durationMs, bytes: originalBytes, mimeType: blob?.type || 'audio/webm' }],
        optimized: false,
        skippedReason: originalBytes < MIN_AUDIO_BYTES ? 'too-short' : 'already-compact',
        originalBytes,
        optimizedBytes: originalBytes,
        compressionRatio: 1,
        durationSec: +(durationMs / 1000).toFixed(2),
        format: 'passthrough',
      };
    }

    try {
      onProgress?.({ phase: 'decode', done: 0, total: 1 });
      const { pcm, sampleRate, durationSec } = await decodeToMono16k(blob, profile.sampleRate, profile.maxDecodeDurationSec, signal);
      const boundaries = planChunkBoundaries(pcm, sampleRate, profile);

      // If short enough and already smaller than 16kHz WAV would be, skip re-encoding
      if (boundaries.length === 1 && /webm|ogg|opus/.test(String(blob.type || '').toLowerCase()) && originalBytes <= pcm.length * 2) {
        return {
          chunks: [{ index: 0, blob, startSec: 0, endSec: +durationSec.toFixed(2), durationMs: Math.round(durationSec * 1000), bytes: originalBytes, mimeType: blob.type || 'audio/webm' }],
          optimized: false,
          skippedReason: 'compact-single-chunk',
          originalBytes,
          optimizedBytes: originalBytes,
          compressionRatio: 1,
          durationSec: +durationSec.toFixed(2),
          format: 'passthrough',
        };
      }

      const hw = typeof navigator !== 'undefined' ? (navigator.hardwareConcurrency || 2) : 2;
      const encodeConcurrency = Math.min(2, Math.max(1, Math.floor(hw / 2)));
      let encodedCount = 0;
      onProgress?.({ phase: 'encode', done: 0, total: boundaries.length });

      const chunks = await boundedMap(boundaries, encodeConcurrency, async (b) => {
        const slice = pcm.subarray(b.startSample, b.endSample);
        const encoded = await encodeChunkWithWorker(slice, sampleRate, profile.targetBitrate, signal);
        const chunkBlob = new Blob([encoded.bytes], { type: encoded.mimeType });
        encodedCount++;
        onProgress?.({ phase: 'encode', done: encodedCount, total: boundaries.length });
        return {
          index: b.index,
          blob: chunkBlob,
          startSec: b.startSec,
          endSec: b.endSec,
          durationMs: Math.round((b.endSec - b.startSec) * 1000),
          bytes: chunkBlob.size,
          mimeType: encoded.mimeType,
          format: encoded.format,
        };
      }, signal);

      const optimizedBytes = chunks.reduce((acc, c) => acc + (c.bytes || 0), 0);
      // Never bloat upload size above original when original already fits in a single direct upload
      const maxSingleUploadBytes = 24 * 1024 * 1024;
      if ((chunks.length === 1 && optimizedBytes >= originalBytes)
        || (chunks.length > 1 && originalBytes <= maxSingleUploadBytes && optimizedBytes > originalBytes * 1.15)) {
        return {
          chunks: [{ index: 0, blob, startSec: 0, endSec: +durationSec.toFixed(2), durationMs: Math.round(durationSec * 1000), bytes: originalBytes, mimeType: blob.type || 'audio/webm' }],
          optimized: false,
          skippedReason: 'original-smaller',
          originalBytes,
          optimizedBytes: originalBytes,
          compressionRatio: 1,
          durationSec: +durationSec.toFixed(2),
          format: 'passthrough',
        };
      }

      return {
        chunks,
        optimized: true,
        skippedReason: null,
        originalBytes,
        optimizedBytes,
        compressionRatio: originalBytes > 0 ? +(optimizedBytes / originalBytes).toFixed(2) : 1,
        durationSec: +durationSec.toFixed(2),
        format: chunks[0]?.format || 'wav-16k-mono',
      };
    } catch (err) {
      if (err?.aborted || err?.name === 'AbortError' || signal?.aborted) throw err;
      // A clip too long for a safe in-memory decode must not be uploaded whole:
      // the original can exceed provider inline limits (Gemini ~20MB, Groq 25MB) and fail with 413.
      if (err?.message === 'duration-exceeds-decode-cap') {
        const safeWholeUploadBytes = 12 * 1024 * 1024;
        if (originalBytes > safeWholeUploadBytes) {
          throw Object.assign(new Error('فایل صوتی بیش از حد طولانی است — فایل کوتاه‌تری انتخاب کن'), { status: 413 });
        }
      }
      // Graceful fallback: never lose user audio on exotic codec or decode failure
      return {
        chunks: [{ index: 0, blob, startSec: 0, endSec: +(durationMs / 1000).toFixed(2), durationMs, bytes: originalBytes, mimeType: blob.type || 'audio/webm' }],
        optimized: false,
        skippedReason: `fallback:${err?.message || 'decode-failed'}`,
        originalBytes,
        optimizedBytes: originalBytes,
        compressionRatio: 1,
        durationSec: +(durationMs / 1000).toFixed(2),
        format: 'passthrough',
      };
    }
  },
};
