// MP3 多句串接：剝除 ID3v2 與 Xing/Info frame（PROTOCOL.md §6）。

const BR_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const BR_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const SR: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

interface FrameInfo {
  length: number;
  sideInfo: number;
  crc: number; // protection bit = 0 時 header 後有 2 bytes CRC，Xing 標記隨之後移
}

/** 若 b[o..] 為合法 MPEG Layer III frame header，回傳 frame 資訊。 */
export function parseFrameHeader(b: Uint8Array, o: number): FrameInfo | null {
  if (o + 4 > b.length) return null;
  if (b[o] !== 0xff || (b[o + 1]! & 0xe0) !== 0xe0) return null;
  const ver = (b[o + 1]! >> 3) & 0x03; // 3=MPEG1 2=MPEG2 0=MPEG2.5 1=reserved
  const layer = (b[o + 1]! >> 1) & 0x03; // 1 = Layer III
  if (ver === 1 || layer !== 1) return null;
  const brIdx = b[o + 2]! >> 4;
  const srIdx = (b[o + 2]! >> 2) & 0x03;
  const pad = (b[o + 2]! >> 1) & 0x01;
  if (brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
  const br = (ver === 3 ? BR_V1_L3 : BR_V2_L3)[brIdx]! * 1000;
  const sr = SR[ver]![srIdx]!;
  const mono = b[o + 3]! >> 6 === 3;
  const length = Math.floor(((ver === 3 ? 144 : 72) * br) / sr) + pad;
  const sideInfo = ver === 3 ? (mono ? 17 : 32) : mono ? 9 : 17;
  const crc = (b[o + 1]! & 0x01) === 0 ? 2 : 0;
  return { length, sideInfo, crc };
}

/** 連續 ID3v2 tag 的結束位移（可能超過 b.length：tag 尚未收齊）。 */
function id3End(b: Uint8Array): number {
  let o = 0;
  // 允許連續多個 ID3 tag
  while (o + 10 <= b.length && b[o] === 0x49 && b[o + 1] === 0x44 && b[o + 2] === 0x33) {
    const size = ((b[o + 6]! & 0x7f) << 21) | ((b[o + 7]! & 0x7f) << 14) | ((b[o + 8]! & 0x7f) << 7) | (b[o + 9]! & 0x7f);
    const footer = (b[o + 5]! & 0x10) !== 0 ? 10 : 0;
    o += 10 + size + footer;
  }
  return o;
}

function skipId3(b: Uint8Array): number {
  return Math.min(id3End(b), b.length);
}

/** 回傳去除 ID3v2 與 Xing/Info frame 後、自第一個 audio frame 開始的 subarray。 */
export function stripMp3Headers(b: Uint8Array): Uint8Array {
  let o = skipId3(b);
  let f: FrameInfo | null = null;
  while (o + 4 <= b.length) {
    f = parseFrameHeader(b, o);
    if (f) break;
    o++;
  }
  if (!f) return b.subarray(b.length);
  const t = o + 4 + f.crc + f.sideInfo;
  if (t + 4 <= b.length) {
    const s = String.fromCharCode(b[t]!, b[t + 1]!, b[t + 2]!, b[t + 3]!);
    if (s === "Xing" || s === "Info") return b.subarray(Math.min(o + f.length, b.length));
  }
  return b.subarray(o);
}

/** 串流版最多緩衝的開頭位元組數；異常超大的 ID3 header 超過此值即放棄等待，直接以目前緩衝剝除後透傳。 */
export const STRIP_STREAM_MAX_BUFFER = 64 * 1024;

/**
 * 串流版：累積開頭位元組直到可判斷（最多 4KB + ID3 大小，上限 STRIP_STREAM_MAX_BUFFER），之後原樣透傳。
 * 用於第 2 句起的 Azure TTS 串流。
 */
export function stripMp3HeadersStream(maxBuffer = STRIP_STREAM_MAX_BUFFER): TransformStream<Uint8Array, Uint8Array> {
  let buf: Uint8Array | null = new Uint8Array(0);
  let skip = 0; // 超大 ID3 尚待丟棄的位元組（不緩衝，只計數）
  const flushBuf = (ctrl: TransformStreamDefaultController<Uint8Array>) => {
    if (!buf) return;
    const out = stripMp3Headers(buf);
    if (out.length) ctrl.enqueue(out);
    buf = null;
  };
  return new TransformStream({
    transform(chunk, ctrl) {
      if (!buf) return ctrl.enqueue(chunk);
      if (skip) {
        const n = Math.min(skip, chunk.length);
        skip -= n;
        chunk = chunk.subarray(n);
        if (!chunk.length) return;
      }
      const n = new Uint8Array(buf.length + chunk.length);
      n.set(buf);
      n.set(chunk, buf.length);
      buf = n;
      if (ready(buf)) return flushBuf(ctrl);
      if (buf.length >= maxBuffer) {
        const end = id3End(buf);
        if (end > buf.length) {
          // ID3 宣告的大小超過緩衝上限：改以計數丟棄剩餘 tag，緩衝歸零後繼續找 frame
          skip = end - buf.length;
          buf = new Uint8Array(0);
        } else {
          flushBuf(ctrl); // 上限內仍找不到 frame：不再等待，剝除可判斷的部分後透傳
        }
      }
    },
    flush(ctrl) {
      flushBuf(ctrl);
    },
  });
}

/** 是否已有足夠位元組判斷檔頭：ID3 已完整、找到 frame 且 Xing 區已涵蓋。 */
function ready(b: Uint8Array): boolean {
  const o = skipId3(b);
  if (o >= b.length) return false;
  for (let i = o; i + 4 <= b.length; i++) {
    const f = parseFrameHeader(b, i);
    if (f) return b.length >= i + f.length + 4;
  }
  return b.length - o > 4096;
}
