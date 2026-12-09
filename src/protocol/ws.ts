// /v2/chat/ws 下行寫入器（多方案規格 §4.2）：與 TlvWriter 相同介面，讓 runTurn 兩種傳輸共用。
// Text = JSON 控制訊號（meta / tts.start / trailer / error）；Binary = raw PCM 16kHz/16-bit/mono。
import type { ErrorCode } from "./tlv";

export const PCM_CHUNK = 4096; // 規格：每塊 2048–4096 bytes；偶數確保不切斷 16-bit 樣本

export interface WsSendLike {
  send(data: string | ArrayBuffer | ArrayBufferView): void;
}

export class WsWriter {
  private metaSent = false;
  private closed = false;
  private pending = new Uint8Array(0);
  private pcmBytes = 0;
  /** 第一個音訊塊送出的時間（ms），算 TTFA 用。 */
  firstAudioMs: number | null = null;
  streamFailed = false;

  constructor(
    private readonly ws: WsSendLike,
    private readonly signal: AbortSignal,
    private readonly metrics: () => Record<string, unknown> = () => ({}),
    private readonly nowMs: () => number = Date.now,
  ) {}

  /** 計費公式以 MP3 32kbps 位元組計（PROTOCOL.md §5）；PCM 16k/16-bit 每秒 32,000 B = MP3 的 8 倍。 */
  get audioBytes(): number {
    return Math.floor(this.pcmBytes / 8);
  }

  private send(d: string | Uint8Array) {
    // Barge-in 後當作客戶端中斷：拋出讓管線停止，並由 runBilledTurn 依已耗用量結算
    if (this.signal.aborted || this.closed) {
      this.streamFailed = true;
      throw new Error("ws turn aborted");
    }
    try {
      this.ws.send(d);
    } catch (e) {
      this.streamFailed = true;
      throw e;
    }
  }

  async meta(obj: object) {
    if (this.metaSent) throw new Error("META already sent");
    this.metaSent = true;
    this.send(JSON.stringify({ type: "meta", ...obj }));
  }

  async audio(pcm: Uint8Array) {
    if (!this.metaSent) throw new Error("AUDIO before META");
    if (!pcm.length) return;
    if (this.pcmBytes === 0) this.send(JSON.stringify({ type: "tts.start", format: "pcm_16k", sample_rate: 16000 }));
    this.pcmBytes += pcm.length;
    const buf = new Uint8Array(this.pending.length + pcm.length);
    buf.set(this.pending);
    buf.set(pcm, this.pending.length);
    let o = 0;
    for (; buf.length - o >= PCM_CHUNK; o += PCM_CHUNK) {
      this.firstAudioMs ??= this.nowMs();
      this.send(buf.slice(o, o + PCM_CHUNK));
    }
    this.pending = buf.slice(o);
  }

  private flush() {
    const n = this.pending.length & ~1;
    if (n) {
      this.firstAudioMs ??= this.nowMs();
      this.send(this.pending.slice(0, n));
    }
    this.pending = new Uint8Array(0);
  }

  async trailer(obj: object) {
    if (!this.metaSent) throw new Error("TRAILER before META");
    this.flush();
    this.send(JSON.stringify({ type: "trailer", ...obj, metrics: this.metrics() }));
    this.closed = true;
  }

  async error(code: ErrorCode, extra: Record<string, string> = {}) {
    this.send(JSON.stringify({ type: "error", code, ...extra }));
    this.closed = true;
  }
}
