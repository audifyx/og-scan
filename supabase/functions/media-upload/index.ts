// OrbitX media-upload — the ONLY way social post media AND DM media
// reach storage.
//
// The mobile app never uploads media directly to a bucket. It posts
// the file here; this function decides from the actual BYTES (never the
// declared MIME type or filename) whether the file is a supported image,
// video or voice note inside the OrbitX limits, then writes it to storage
// with a server-generated name. Anything else is rejected before it lands:
//
//   images  JPEG / PNG / WebP / GIF          < 5 MB
//   videos  MP4 / MOV / WebM                 <= 15 MB and <= 60 s
//   audio   M4A / AAC / MP3 / OGG (DM only)  <= 5 MB
//
// Validation layers:
//   1. Auth: a real signed-in user JWT (anon tokens rejected).
//   2. Size caps per sniffed type (hard 15 MB ceiling before sniffing).
//   3. Magic-byte sniffing + structural checks (PNG IEND tail, JPEG EOI
//      tail, GIF trailer, WebP RIFF size, MP4 ftyp brand allowlist,
//      WebM DocType must be "webm", M4A audio-only track check, MP3/ADTS
//      frame walks, OGG codec header). Trailing payloads after an image's
//      end marker (polyglot trick) are rejected.
//   4. Video duration parsed from the container itself (MP4/MOV mvhd,
//      WebM EBML Duration) — client-reported duration is never trusted.
//      A video whose duration cannot be parsed is rejected, not waved in.
//   5. Per-user rate limit (40 uploads/hour across media buckets).
//   6. Server-generated object name `<uid>/<uuid>.<ext-from-sniffed-type>`
//      — user-supplied names/extensions never reach storage.
// Storage buckets ALSO carry file_size_limit + allowed_mime_types and
// RLS with no client write path (migrations 20261202_social_media.sql,
// 20261202_dm_media_lockdown.sql) as a second wall.
//
// Request: POST multipart/form-data { file: <binary>, scope: "post" | "community" | "dm" }
// Response: { ok:true, url, path, media_type, mime, size, width, height, duration_ms }
//        or { ok:false, code, error } with a user-readable error string.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const ANON = Deno.env.get("SUPABASE_ANON_KEY") || "";
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const IMAGE_MAX = 5 * 1024 * 1024; // images must be UNDER 5 MB (strictly <)
const VIDEO_MAX = 15 * 1024 * 1024; // videos at most 15 MB
const VIDEO_MAX_MS = 60_000; // videos at most 1 minute
const AUDIO_MAX = 5 * 1024 * 1024; // voice notes at most 5 MB
const RATE_LIMIT_PER_HOUR = 40;

function fail(status: number, code: string, error: string): Response {
  return new Response(JSON.stringify({ ok: false, code, error }), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

async function requireUser(req: Request) {
  const authz = req.headers.get("Authorization") || "";
  const token = authz.replace(/^Bearer\s+/i, "").trim();
  if (!token || token === ANON) return null;
  const client = createClient(SUPABASE_URL, ANON, { auth: { persistSession: false } });
  const { data, error } = await client.auth.getUser(token);
  if (error || !data.user?.id) return null;
  return data.user;
}

// ---------------------------------------------------------------------------
// Byte helpers
// ---------------------------------------------------------------------------
function startsWith(b: Uint8Array, sig: number[], off = 0): boolean {
  if (b.length < off + sig.length) return false;
  for (let i = 0; i < sig.length; i++) if (b[off + i] !== sig[i]) return false;
  return true;
}
function ascii(b: Uint8Array, off: number, len: number): string {
  let s = "";
  for (let i = 0; i < len && off + i < b.length; i++) s += String.fromCharCode(b[off + i]);
  return s;
}
function u32be(b: Uint8Array, off: number): number {
  return ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0;
}
function u32le(b: Uint8Array, off: number): number {
  return (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0;
}
function u16le(b: Uint8Array, off: number): number {
  return b[off] | (b[off + 1] << 8);
}
function u16be(b: Uint8Array, off: number): number {
  return (b[off] << 8) | b[off + 1];
}

interface Sniffed {
  kind: "image" | "video" | "audio";
  mime: string;
  ext: string;
  width: number | null;
  height: number | null;
  durationMs: number | null;
}

// ---------------------------------------------------------------------------
// Image sniffing (magic + structure + dimensions)
// ---------------------------------------------------------------------------
function sniffJpeg(b: Uint8Array): Sniffed | null {
  if (!startsWith(b, [0xff, 0xd8, 0xff])) return null;
  // EOI marker must sit at (or within a few bytes of) the very end —
  // anything substantial after it is an appended payload.
  let eoi = -1;
  for (let i = b.length - 2; i >= Math.max(2, b.length - 4096); i--) {
    if (b[i] === 0xff && b[i + 1] === 0xd9) { eoi = i; break; }
  }
  if (eoi < 0 || b.length - (eoi + 2) > 16) return null;
  // Dimensions: walk segments to a Start-Of-Frame marker.
  let width: number | null = null;
  let height: number | null = null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) break;
    const marker = b[i + 1];
    if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS: no SOF found
    const segLen = u16be(b, i + 2);
    if (segLen < 2) break;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      height = u16be(b, i + 5);
      width = u16be(b, i + 7);
      break;
    }
    i += 2 + segLen;
  }
  return { kind: "image", mime: "image/jpeg", ext: "jpg", width, height, durationMs: null };
}

function sniffPng(b: Uint8Array): Sniffed | null {
  if (!startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return null;
  // Final chunk must be IEND (12 bytes: len 0, "IEND", CRC).
  if (b.length < 33 || ascii(b, b.length - 8, 4) !== "IEND") return null;
  // IHDR is the first chunk: width/height big-endian at 16/20.
  if (ascii(b, 12, 4) !== "IHDR") return null;
  const width = u32be(b, 16);
  const height = u32be(b, 20);
  if (!width || !height || width > 20000 || height > 20000) return null;
  return { kind: "image", mime: "image/png", ext: "png", width, height, durationMs: null };
}

function sniffGif(b: Uint8Array): Sniffed | null {
  if (!startsWith(b, [0x47, 0x49, 0x46, 0x38])) return null; // GIF8
  const ver = ascii(b, 4, 2);
  if (ver !== "7a" && ver !== "9a") return null;
  if (b[b.length - 1] !== 0x3b) return null; // trailer byte
  const width = u16le(b, 6);
  const height = u16le(b, 8);
  if (!width || !height) return null;
  return { kind: "image", mime: "image/gif", ext: "gif", width, height, durationMs: null };
}

function sniffWebp(b: Uint8Array): Sniffed | null {
  if (!startsWith(b, [0x52, 0x49, 0x46, 0x46]) || ascii(b, 8, 4) !== "WEBP") return null;
  const riffSize = u32le(b, 4);
  // RIFF size counts everything after the size field; allow the odd-byte pad.
  if (Math.abs(riffSize + 8 - b.length) > 1) return null;
  let width: number | null = null;
  let height: number | null = null;
  const chunk = ascii(b, 12, 4);
  if (chunk === "VP8X" && b.length >= 30) {
    width = (b[24] | (b[25] << 8) | (b[26] << 16)) + 1;
    height = (b[27] | (b[28] << 8) | (b[29] << 16)) + 1;
  } else if (chunk === "VP8 " && b.length >= 30) {
    width = u16le(b, 26) & 0x3fff;
    height = u16le(b, 28) & 0x3fff;
  } else if (chunk === "VP8L" && b.length >= 25) {
    const bits = u32le(b, 21);
    width = (bits & 0x3fff) + 1;
    height = ((bits >> 14) & 0x3fff) + 1;
  } else {
    return null;
  }
  if (!width || !height) return null;
  return { kind: "image", mime: "image/webp", ext: "webp", width, height, durationMs: null };
}

// ---------------------------------------------------------------------------
// MP4 / MOV sniffing (ftyp brand allowlist + mvhd duration + tkhd dims)
// ---------------------------------------------------------------------------
const MP4_BRANDS = new Set([
  "isom", "iso2", "iso3", "iso4", "iso5", "iso6", "avc1", "mp41", "mp42",
  "M4V ", "M4VH", "M4VP", "dash", "MSNV", "3gp4", "3gp5", "3gp6", "3gpp",
]);
const MOV_BRANDS = new Set(["qt  "]);

interface Box { type: string; start: number; size: number; header: number }
function readBox(b: Uint8Array, off: number, end: number): Box | null {
  if (off + 8 > end) return null;
  let size = u32be(b, off);
  const type = ascii(b, off + 4, 4);
  let header = 8;
  if (size === 1) {
    if (off + 16 > end) return null;
    const hi = u32be(b, off + 8);
    const lo = u32be(b, off + 12);
    size = hi * 4294967296 + lo;
    header = 16;
  } else if (size === 0) {
    size = end - off;
  }
  if (size < header || off + size > end) return null;
  return { type, start: off, size, header };
}

function parseMp4Duration(b: Uint8Array, moov: Box): { durationMs: number | null; width: number | null; height: number | null; hasVideo: boolean; hasAudio: boolean } {
  let durationMs: number | null = null;
  let width: number | null = null;
  let height: number | null = null;
  let hasVideo = false;
  let hasAudio = false;
  let off = moov.start + moov.header;
  const end = moov.start + moov.size;
  while (off < end) {
    const box = readBox(b, off, end);
    if (!box) break;
    const content = box.start + box.header;
    if (box.type === "mvhd") {
      const version = b[content];
      if (version === 0 && content + 20 <= box.start + box.size) {
        const timescale = u32be(b, content + 12);
        const duration = u32be(b, content + 16);
        if (timescale > 0) durationMs = Math.round((duration / timescale) * 1000);
      } else if (version === 1 && content + 32 <= box.start + box.size) {
        const timescale = u32be(b, content + 20);
        const hi = u32be(b, content + 24);
        const lo = u32be(b, content + 28);
        const duration = hi * 4294967296 + lo;
        if (timescale > 0) durationMs = Math.round((duration / timescale) * 1000);
      }
    } else if (box.type === "trak") {
      let tOff = content;
      const tEnd = box.start + box.size;
      while (tOff < tEnd) {
        const tBox = readBox(b, tOff, tEnd);
        if (!tBox) break;
        if (tBox.type === "tkhd" && tBox.size >= tBox.header + 8) {
          // width/height are the last 8 bytes of tkhd (16.16 fixed point).
          const wOff = tBox.start + tBox.size - 8;
          const w = Math.round(u32be(b, wOff) / 65536);
          const h = Math.round(u32be(b, wOff + 4) / 65536);
          if (w > 0 && h > 0 && (width === null || w * h > (width ?? 0) * (height ?? 0))) {
            width = w;
            height = h;
          }
        } else if (tBox.type === "mdia") {
          // mdia → hdlr: handler_type at content+8 ("vide"/"soun"/...).
          let mOff = tBox.start + tBox.header;
          const mEnd = tBox.start + tBox.size;
          while (mOff < mEnd) {
            const mBox = readBox(b, mOff, mEnd);
            if (!mBox) break;
            if (mBox.type === "hdlr" && mBox.size >= mBox.header + 12) {
              const handler = ascii(b, mBox.start + mBox.header + 8, 4);
              if (handler === "vide") hasVideo = true;
              if (handler === "soun") hasAudio = true;
            }
            mOff += mBox.size;
          }
        }
        tOff += tBox.size;
      }
    }
    off += box.size;
  }
  return { durationMs, width, height, hasVideo, hasAudio };
}

const M4A_BRANDS = new Set(["M4A ", "M4B "]);

function sniffMp4(b: Uint8Array): Sniffed | null {
  if (b.length < 16 || ascii(b, 4, 4) !== "ftyp") return null;
  const brand = ascii(b, 8, 4);
  const isMov = MOV_BRANDS.has(brand);
  const isM4aBrand = M4A_BRANDS.has(brand);
  if (!isMov && !isM4aBrand && !MP4_BRANDS.has(brand)) return null;
  // Walk top-level boxes to find moov (may sit after mdat in some files).
  let moov: Box | null = null;
  let off = 0;
  while (off < b.length) {
    const box = readBox(b, off, b.length);
    if (!box) return null;
    if (box.type === "moov") { moov = box; break; }
    off += box.size;
  }
  if (!moov) return null;
  const { durationMs, width, height, hasVideo, hasAudio } = parseMp4Duration(b, moov);
  // Audio-only MP4 family = voice note. Phone recorders write M4A/M4B
  // brands, but Android's muxer often writes mp42/isom — the track
  // handlers decide, not the brand alone. A file with a video track is
  // a video even under an M4A brand.
  if (!hasVideo && hasAudio) {
    return { kind: "audio", mime: "audio/mp4", ext: "m4a", width: null, height: null, durationMs };
  }
  if (isM4aBrand) return null; // M4A brand without a clean audio track: reject
  if (!hasVideo && !hasAudio) {
    // No handler info parsed (exotic box layout): fall back to tkhd dims.
    if (width === null) return null;
  }
  return {
    kind: "video",
    mime: isMov ? "video/quicktime" : "video/mp4",
    ext: isMov ? "mov" : "mp4",
    width,
    height,
    durationMs,
  };
}

// ---------------------------------------------------------------------------
// WebM sniffing (EBML header + DocType + Duration)
// ---------------------------------------------------------------------------
function readEbmlId(b: Uint8Array, off: number): { id: number; len: number } | null {
  if (off >= b.length) return null;
  const first = b[off];
  let len = 0;
  if (first & 0x80) len = 1;
  else if (first & 0x40) len = 2;
  else if (first & 0x20) len = 3;
  else if (first & 0x10) len = 4;
  else return null;
  if (off + len > b.length) return null;
  let id = 0;
  for (let i = 0; i < len; i++) id = id * 256 + b[off + i];
  return { id, len };
}
function readEbmlSize(b: Uint8Array, off: number): { size: number; len: number; unknown: boolean } | null {
  if (off >= b.length) return null;
  const first = b[off];
  let len = 0;
  let mask = 0;
  if (first & 0x80) { len = 1; mask = 0x7f; }
  else if (first & 0x40) { len = 2; mask = 0x3f; }
  else if (first & 0x20) { len = 3; mask = 0x1f; }
  else if (first & 0x10) { len = 4; mask = 0x0f; }
  else if (first & 0x08) { len = 5; mask = 0x07; }
  else if (first & 0x04) { len = 6; mask = 0x03; }
  else if (first & 0x02) { len = 7; mask = 0x01; }
  else if (first & 0x01) { len = 8; mask = 0x00; }
  else return null;
  if (off + len > b.length) return null;
  let size = first & mask;
  let allOnes = size === mask;
  for (let i = 1; i < len; i++) {
    size = size * 256 + b[off + i];
    if (b[off + i] !== 0xff) allOnes = false;
  }
  return { size, len, unknown: allOnes };
}

function sniffWebm(b: Uint8Array): Sniffed | null {
  if (!startsWith(b, [0x1a, 0x45, 0xdf, 0xa3])) return null;
  // EBML header: find DocType (0x4282) — must be "webm" (not matroska).
  const head = readEbmlId(b, 0);
  if (!head) return null;
  const headSize = readEbmlSize(b, head.len);
  if (!headSize) return null;
  let off = head.len + headSize.len;
  const headEnd = Math.min(b.length, off + headSize.size);
  let docType = "";
  while (off < headEnd) {
    const el = readEbmlId(b, off);
    if (!el) break;
    const sz = readEbmlSize(b, off + el.len);
    if (!sz) break;
    const dataOff = off + el.len + sz.len;
    if (el.id === 0x4282) docType = ascii(b, dataOff, sz.size);
    off = dataOff + sz.size;
  }
  if (docType !== "webm") return null;

  // Segment (0x18538067) → Info (0x1549A966) → TimestampScale + Duration.
  let durationMs: number | null = null;
  let segOff = headEnd;
  const seg = readEbmlId(b, segOff);
  if (seg && seg.id === 0x18538067) {
    const segSize = readEbmlSize(b, segOff + seg.len);
    if (segSize) {
      let iOff = segOff + seg.len + segSize.len;
      const segEnd = segSize.unknown ? b.length : Math.min(b.length, iOff + segSize.size);
      // Scan top-level segment children for Info (stop at first Cluster).
      while (iOff < segEnd) {
        const el = readEbmlId(b, iOff);
        if (!el) break;
        const sz = readEbmlSize(b, iOff + el.len);
        if (!sz) break;
        const dataOff = iOff + el.len + sz.len;
        if (el.id === 0x1f43b675) break; // Cluster: metadata is behind us
        if (el.id === 0x1549a966) {
          let timestampScale = 1_000_000;
          let duration: number | null = null;
          let cOff = dataOff;
          const cEnd = Math.min(segEnd, dataOff + sz.size);
          while (cOff < cEnd) {
            const cEl = readEbmlId(b, cOff);
            if (!cEl) break;
            const cSz = readEbmlSize(b, cOff + cEl.len);
            if (!cSz) break;
            const cData = cOff + cEl.len + cSz.len;
            if (cEl.id === 0x2ad7b1) {
              let v = 0;
              for (let i = 0; i < cSz.size; i++) v = v * 256 + b[cData + i];
              if (v > 0) timestampScale = v;
            } else if (cEl.id === 0x4489) {
              const view = new DataView(b.buffer, b.byteOffset + cData, cSz.size);
              if (cSz.size === 4) duration = view.getFloat32(0);
              else if (cSz.size === 8) duration = view.getFloat64(0);
            }
            cOff = cData + cSz.size;
          }
          if (duration !== null && isFinite(duration) && duration >= 0) {
            durationMs = Math.round((duration * timestampScale) / 1_000_000);
          }
          break;
        }
        if (sz.unknown) break;
        iOff = dataOff + sz.size;
      }
    }
  }
  return { kind: "video", mime: "video/webm", ext: "webm", width: null, height: null, durationMs };
}

// ---------------------------------------------------------------------------
// Audio sniffing (voice notes: MP3 frame walk, AAC ADTS frame walk, OGG)
// ---------------------------------------------------------------------------
function id3v2End(b: Uint8Array): number {
  // Returns offset just past an ID3v2 tag, or 0 when there is none.
  if (!startsWith(b, [0x49, 0x44, 0x33]) || b.length < 10) return 0; // "ID3"
  const size = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f);
  const footer = (b[5] & 0x10) !== 0 ? 10 : 0;
  const end = 10 + size + footer;
  return end <= b.length ? end : -1;
}

const MP3_BITRATES_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MP3_BITRATES_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const MP3_RATES: Record<number, number[]> = {
  3: [44100, 48000, 32000], // MPEG1
  2: [22050, 24000, 16000], // MPEG2
  0: [11025, 12000, 8000], // MPEG2.5
};

function mp3FrameLen(b: Uint8Array, off: number): number {
  if (off + 4 > b.length) return 0;
  const h = u32be(b, off);
  if ((h >>> 21) !== 0x7ff) return 0; // 11-bit sync
  const version = (h >>> 19) & 0x3;
  const layer = (h >>> 17) & 0x3;
  if (version === 1 || layer !== 1) return 0; // reserved version / not Layer III
  const brIdx = (h >>> 12) & 0xf;
  const srIdx = (h >>> 10) & 0x3;
  const padding = (h >>> 9) & 0x1;
  if (brIdx === 0 || brIdx === 15 || srIdx === 3) return 0;
  const bitrate = (version === 3 ? MP3_BITRATES_V1 : MP3_BITRATES_V2)[brIdx] * 1000;
  const rate = MP3_RATES[version][srIdx];
  const coef = version === 3 ? 144 : 72;
  return Math.floor((coef * bitrate) / rate) + padding;
}

function sniffMp3(b: Uint8Array): Sniffed | null {
  let off = id3v2End(b);
  if (off < 0) return null;
  // Walk frames to EOF: every frame must parse and tile the file (a
  // trailing 128-byte ID3v1 tag is the one allowed remainder).
  let frames = 0;
  while (off < b.length) {
    if (b.length - off === 128 && ascii(b, off, 3) === "TAG") break; // ID3v1
    const len = mp3FrameLen(b, off);
    if (len < 4 || off + len > b.length) return null;
    off += len;
    frames++;
    if (frames > 200_000) return null;
  }
  if (frames < 2) return null;
  return { kind: "audio", mime: "audio/mpeg", ext: "mp3", width: null, height: null, durationMs: null };
}

function sniffAdts(b: Uint8Array): Sniffed | null {
  let off = id3v2End(b);
  if (off < 0) return null;
  let frames = 0;
  while (off < b.length) {
    if (off + 7 > b.length) return null;
    if (b[off] !== 0xff || (b[off + 1] & 0xf6) !== 0xf0) return null; // sync, layer 00
    const frameLen = ((b[off + 3] & 0x03) << 11) | (b[off + 4] << 3) | (b[off + 5] >> 5);
    if (frameLen < 7 || off + frameLen > b.length) return null;
    off += frameLen;
    frames++;
    if (frames > 200_000) return null;
  }
  if (frames < 3) return null;
  return { kind: "audio", mime: "audio/aac", ext: "aac", width: null, height: null, durationMs: null };
}

function sniffOggAudio(b: Uint8Array): Sniffed | null {
  if (!startsWith(b, [0x4f, 0x67, 0x67, 0x53])) return null; // "OggS"
  if (b.length < 27 || b[4] !== 0) return null; // stream structure version
  // First page payload must carry a Vorbis or Opus identification header
  // (Theora video in OGG is not an accepted voice-note format).
  const segCount = b[26];
  let payloadOff = 27 + segCount;
  if (payloadOff >= b.length) return null;
  const head = b.subarray(payloadOff, Math.min(b.length, payloadOff + 64));
  const hasVorbis = head.length >= 7 && head[0] === 0x01 && ascii(head, 1, 6) === "vorbis";
  const hasOpus = ascii(head, 0, 8) === "OpusHead";
  if (!hasVorbis && !hasOpus) return null;
  return { kind: "audio", mime: "audio/ogg", ext: "ogg", width: null, height: null, durationMs: null };
}

function sniff(b: Uint8Array): Sniffed | null {
  return (
    sniffJpeg(b) ?? sniffPng(b) ?? sniffGif(b) ?? sniffWebp(b) ??
    sniffMp4(b) ?? sniffWebm(b) ?? sniffMp3(b) ?? sniffAdts(b) ?? sniffOggAudio(b)
  );
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return fail(405, "method", "Method not allowed.");

  const user = await requireUser(req);
  if (!user) return fail(401, "auth", "Sign in to upload media.");

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return fail(400, "bad_request", "Upload failed — the file could not be read.");
  }
  const file = form.get("file");
  const scope = String(form.get("scope") || "post");
  if (!(file instanceof File) || file.size === 0) {
    return fail(400, "no_file", "No file was attached.");
  }
  if (scope !== "post" && scope !== "community" && scope !== "dm") {
    return fail(400, "bad_scope", "Upload failed — unknown destination.");
  }
  // Hard ceiling before we spend memory sniffing.
  if (file.size > VIDEO_MAX) {
    return fail(413, "too_large", "Videos must be 15 MB or smaller, and images must be under 5 MB.");
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const sniffed = sniff(bytes);
  if (!sniffed) {
    return fail(415, "unsupported", scope === "dm"
      ? "That file type isn't supported. Use a JPG, PNG, WebP or GIF image, an MP4, MOV or WebM video, or a voice note."
      : "That file type isn't supported. Use a JPG, PNG, WebP or GIF image, or an MP4, MOV or WebM video.");
  }
  if (sniffed.kind === "audio" && scope !== "dm") {
    return fail(415, "unsupported", "That file type isn't supported. Use a JPG, PNG, WebP or GIF image, or an MP4, MOV or WebM video.");
  }
  if (sniffed.kind === "image" && bytes.length >= IMAGE_MAX) {
    return fail(413, "image_too_large", "Images must be under 5 MB.");
  }
  if (sniffed.kind === "audio" && bytes.length > AUDIO_MAX) {
    return fail(413, "audio_too_large", "Voice notes must be 5 MB or smaller.");
  }
  if (sniffed.kind === "video") {
    if (bytes.length > VIDEO_MAX) {
      return fail(413, "video_too_large", "Videos must be 15 MB or smaller.");
    }
    if (sniffed.durationMs === null) {
      return fail(415, "unverifiable_video", "That video couldn't be verified. Try an MP4 recorded on your phone.");
    }
    if (sniffed.durationMs > VIDEO_MAX_MS) {
      return fail(413, "video_too_long", "Videos can be at most 1 minute long.");
    }
  }

  const admin = createClient(SUPABASE_URL, SERVICE, { auth: { persistSession: false } });

  // Rate limit: count this user's objects across social buckets in the
  // last hour via the storage list API (ground truth, no extra table).
  const sinceMs = Date.now() - 3600_000;
  let recentCount = 0;
  for (const bkt of ["post-images", "reel-media", "community-images", "community-videos", "dm-media"]) {
    const { data: listed } = await admin.storage.from(bkt).list(user.id, { limit: 100 });
    for (const obj of listed ?? []) {
      const t = obj.created_at ? Date.parse(obj.created_at) : NaN;
      if (isFinite(t) && t >= sinceMs) recentCount++;
    }
  }
  if (recentCount >= RATE_LIMIT_PER_HOUR) {
    return fail(429, "rate_limited", "Upload limit reached — try again in a little while.");
  }

  const bucket =
    scope === "dm"
      ? "dm-media"
      : scope === "community"
        ? sniffed.kind === "image" ? "community-images" : "community-videos"
        : sniffed.kind === "image" ? "post-images" : "reel-media";
  const path = `${user.id}/${crypto.randomUUID()}.${sniffed.ext}`;

  const { error: upErr } = await admin.storage.from(bucket).upload(path, bytes, {
    contentType: sniffed.mime,
    upsert: false,
  });
  if (upErr) {
    console.error("media-upload storage error:", upErr.message);
    return fail(502, "storage", "Upload failed — storage rejected the file. Try again.");
  }
  const { data: pub } = admin.storage.from(bucket).getPublicUrl(path);

  return new Response(
    JSON.stringify({
      ok: true,
      url: pub.publicUrl,
      path,
      bucket,
      media_type: sniffed.kind,
      mime: sniffed.mime,
      size: bytes.length,
      width: sniffed.width,
      height: sniffed.height,
      duration_ms: sniffed.durationMs,
    }),
    { headers: { ...CORS, "Content-Type": "application/json" } },
  );
});
