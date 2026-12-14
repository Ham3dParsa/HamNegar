import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_AUDIO_PROFILE,
  shouldOptimizeBlob,
  findBestSplitSample,
  planChunkBoundaries,
  encodeWav16kMono,
  boundedMap,
  mergeChunkTranscripts,
} from './audioOptimizer.js';

test('shouldOptimizeBlob skips already-compact short opus/webm recordings', () => {
  // 10s of 64kbps webm/opus (~80KB) — already optimal
  assert.equal(
    shouldOptimizeBlob({ size: 80_000, type: 'audio/webm;codecs=opus', durationMs: 10_000 }),
    false,
  );
  // 200s of 64kbps webm/opus (~1.6MB) — long duration needs chunking
  assert.equal(
    shouldOptimizeBlob({ size: 1_600_000, type: 'audio/webm;codecs=opus', durationMs: 200_000 }),
    true,
  );
  // 256kbps mp3 (~3.2MB for 100s) or uncompressed wav — needs optimization
  assert.equal(
    shouldOptimizeBlob({ size: 2_500_000, type: 'audio/wav', durationMs: 15_000 }),
    true,
  );
  assert.equal(
    shouldOptimizeBlob({ size: 3_200_000, type: 'audio/mpeg', durationMs: 100_000 }),
    true,
  );
  // Too tiny (< 800 bytes) or above OOM decode cap (> 48MB) — skip
  assert.equal(
    shouldOptimizeBlob({ size: 400, type: 'audio/webm', durationMs: 0 }),
    false,
  );
  assert.equal(
    shouldOptimizeBlob({ size: 60 * 1024 * 1024, type: 'audio/mpeg', durationMs: 3600_000 }),
    false,
  );
});

test('findBestSplitSample picks the lowest-energy silence point in window', () => {
  const sr = 1000; // 1kHz for clean math
  const pcm = new Float32Array(20_000).fill(0.5); // loud speech everywhere
  // Place a 400ms silence valley around sample 10_500 (10_300..10_700)
  for (let i = 10_300; i < 10_700; i++) pcm[i] = 0.001;

  const split = findBestSplitSample(pcm, sr, 10_000, 1000);
  assert.ok(split >= 10_300 && split <= 10_700, `expected split in silence [10300, 10700], got ${split}`);
});

test('planChunkBoundaries covers entire PCM with zero gaps or overlaps', () => {
  const sr = 1000;
  const totalSec = 230;
  const pcm = new Float32Array(totalSec * sr).fill(0.2);
  // Add silence valleys near 90s and 180s
  for (let i = 89_000; i < 89_500; i++) pcm[i] = 0.0;
  for (let i = 181_000; i < 181_500; i++) pcm[i] = 0.0;

  const profile = { ...DEFAULT_AUDIO_PROFILE, chunkTargetSec: 90, silenceWindowSec: 5, minChunkSec: 15 };
  const chunks = planChunkBoundaries(pcm, sr, profile);

  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].index, 0);
  assert.equal(chunks[0].startSample, 0);
  assert.equal(chunks[0].endSample, chunks[1].startSample);
  assert.equal(chunks[1].endSample, chunks[2].startSample);
  assert.equal(chunks[2].endSample, pcm.length);
  assert.ok(chunks[0].endSample >= 89_000 && chunks[0].endSample <= 89_500);
  assert.ok(chunks[1].endSample >= 181_000 && chunks[1].endSample <= 181_500);
});

test('encodeWav16kMono produces valid 16-bit mono PCM RIFF header and samples', () => {
  const pcm = new Float32Array([0, 0.5, -0.5, 1, -1]);
  const bytes = encodeWav16kMono(pcm, 16000);
  assert.equal(bytes.byteLength, 44 + pcm.length * 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(String.fromCharCode(...bytes.slice(0, 4)), 'RIFF');
  assert.equal(String.fromCharCode(...bytes.slice(8, 12)), 'WAVE');
  assert.equal(view.getUint16(22, true), 1); // mono
  assert.equal(view.getUint32(24, true), 16000); // 16kHz
  assert.equal(view.getUint16(34, true), 16); // 16-bit
});

test('boundedMap preserves exact input order even when tasks finish out of order', async () => {
  const items = [
    { id: 0, delay: 40 },
    { id: 1, delay: 5 },
    { id: 2, delay: 25 },
    { id: 3, delay: 1 },
  ];
  let inFlight = 0;
  let maxInFlight = 0;
  const out = await boundedMap(items, 2, async (item) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, item.delay));
    inFlight--;
    return `chunk-${item.id}`;
  });

  assert.deepEqual(out, ['chunk-0', 'chunk-1', 'chunk-2', 'chunk-3']);
  assert.ok(maxInFlight <= 2, `expected max concurrency <= 2, got ${maxInFlight}`);
});

test('boundedMap aborts cleanly on AbortSignal', async () => {
  const ctrl = new AbortController();
  const items = [0, 1, 2, 3];
  setTimeout(() => ctrl.abort(), 10);
  await assert.rejects(
    () => boundedMap(items, 2, async () => {
      await new Promise((r) => setTimeout(r, 80));
      return 'ok';
    }, ctrl.signal),
    (err) => err.aborted === true || err.name === 'AbortError',
  );
});

test('mergeChunkTranscripts joins ordered chunks cleanly and strips empty chunks', () => {
  const merged = mergeChunkTranscripts([
    'سلام دوستان،',
    '',
    '   ',
    'امروز درباره معماری نرم‌افزار صحبت می‌کنیم.',
    'امیدوارم مفید باشد.',
  ]);
  assert.equal(merged, 'سلام دوستان، امروز درباره معماری نرم‌افزار صحبت می‌کنیم. امیدوارم مفید باشد.');
});
