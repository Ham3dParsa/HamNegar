// Web Worker: off-main-thread speech audio encoder.
// Uses WebCodecs AudioEncoder (Opus @ targetBitrate in an Ogg/Opus container) when supported,
// and falls back cleanly to 16kHz Mono 16-bit PCM WAV.

function encodeWav16kMono(pcm, sampleRate = 16000) {
  const numSamples = pcm.length;
  const dataBytes = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }
  return buf;
}

// Minimal Ogg CRC32 table (polynomial 0x04c11db7, unreflected)
const OGG_CRC = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
    t[i] = r >>> 0;
  }
  return t;
})();

function oggCrc32(bytes) {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) {
    crc = ((crc << 8) ^ OGG_CRC[((crc >>> 24) & 0xff) ^ bytes[i]]) >>> 0;
  }
  return crc >>> 0;
}

function makeOggPage(packets, { headerType = 0, granulePos = 0n, serial = 0x484e4752, seq = 0 }) {
  const segs = [];
  let payloadLen = 0;
  for (const p of packets) {
    payloadLen += p.length;
    let rem = p.length;
    while (rem >= 255) { segs.push(255); rem -= 255; }
    segs.push(rem);
  }
  const headerLen = 27 + segs.length;
  const page = new Uint8Array(headerLen + payloadLen);
  const dv = new DataView(page.buffer);
  page[0] = 0x4f; page[1] = 0x67; page[2] = 0x67; page[3] = 0x53; // "OggS"
  page[4] = 0; // version
  page[5] = headerType;
  dv.setBigUint64(6, BigInt(granulePos), true);
  dv.setUint32(14, serial >>> 0, true);
  dv.setUint32(18, seq >>> 0, true);
  dv.setUint32(22, 0, true); // CRC placeholder
  page[26] = segs.length;
  for (let i = 0; i < segs.length; i++) page[27 + i] = segs[i];
  let off = headerLen;
  for (const p of packets) { page.set(p, off); off += p.length; }
  dv.setUint32(22, oggCrc32(page), true);
  return page;
}

async function encodeOpusOgg(pcm, sampleRate, bitrate) {
  if (typeof AudioEncoder !== 'function' || typeof AudioData !== 'function') return null;
  const cfg = { codec: 'opus', sampleRate, numberOfChannels: 1, bitrate: Math.max(24000, Math.min(128000, bitrate || 64000)) };
  const support = await AudioEncoder.isConfigSupported(cfg);
  if (!support?.supported) return null;

  const packets = [];
  let encError = null;
  const encoder = new AudioEncoder({
    output: (chunk) => {
      const buf = new Uint8Array(chunk.byteLength);
      chunk.copyTo(buf);
      packets.push({ data: buf, duration: chunk.duration || 20000 });
    },
    error: (e) => { encError = e; },
  });
  encoder.configure(cfg);

  const blockSamples = Math.floor(sampleRate * 0.5); // feed 0.5s AudioData frames
  for (let offset = 0; offset < pcm.length; offset += blockSamples) {
    const end = Math.min(pcm.length, offset + blockSamples);
    const slice = pcm.subarray(offset, end);
    const timestamp = Math.round((offset / sampleRate) * 1_000_000);
    const ad = new AudioData({
      format: 'f32',
      sampleRate,
      numberOfFrames: slice.length,
      numberOfChannels: 1,
      timestamp,
      data: slice,
    });
    encoder.encode(ad);
    ad.close();
  }
  await encoder.flush();
  encoder.close();
  if (encError || packets.length === 0) return null;

  // Build OpusHead (19 bytes) + OpusTags
  const opusHead = new Uint8Array(19);
  const hdv = new DataView(opusHead.buffer);
  opusHead.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0); // "OpusHead"
  opusHead[8] = 1; // version
  opusHead[9] = 1; // channels
  hdv.setUint16(10, 312, true); // pre-skip (48kHz samples)
  hdv.setUint32(12, sampleRate, true);
  hdv.setInt16(16, 0, true); // output gain
  opusHead[18] = 0; // channel mapping

  const vendor = new TextEncoder().encode('HamNegar');
  const opusTags = new Uint8Array(16 + vendor.length);
  const tdv = new DataView(opusTags.buffer);
  opusTags.set([0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73], 0); // "OpusTags"
  tdv.setUint32(8, vendor.length, true);
  opusTags.set(vendor, 12);
  tdv.setUint32(12 + vendor.length, 0, true);

  const pages = [];
  let seq = 0;
  pages.push(makeOggPage([opusHead], { headerType: 0x02, granulePos: 0n, seq: seq++ }));
  pages.push(makeOggPage([opusTags], { headerType: 0x00, granulePos: 0n, seq: seq++ }));

  let granule = 0n;
  const batch = [];
  for (let i = 0; i < packets.length; i++) {
    batch.push(packets[i].data);
    granule += BigInt(Math.round((packets[i].duration / 1_000_000) * 48000));
    const isLast = i === packets.length - 1;
    if (batch.length >= 25 || isLast) {
      pages.push(makeOggPage(batch.splice(0), { headerType: isLast ? 0x04 : 0x00, granulePos: granule, seq: seq++ }));
    }
  }

  const totalLen = pages.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of pages) { out.set(p, pos); pos += p.length; }
  return out.buffer;
}

self.onmessage = async (e) => {
  const { pcm, sampleRate = 16000, targetBitrate = 64000 } = e.data || {};
  try {
    if (!pcm || !pcm.length) throw new Error('empty pcm');
    const opusBuf = await encodeOpusOgg(pcm, sampleRate, targetBitrate).catch(() => null);
    if (opusBuf) {
      self.postMessage({ ok: true, bytes: opusBuf, mimeType: 'audio/ogg', format: 'ogg-opus-64k' }, [opusBuf]);
      return;
    }
    const wavBuf = encodeWav16kMono(pcm, sampleRate);
    self.postMessage({ ok: true, bytes: wavBuf, mimeType: 'audio/wav', format: 'wav-16k-mono' }, [wavBuf]);
  } catch (err) {
    self.postMessage({ ok: false, error: err?.message || 'encode-failed' });
  }
};
