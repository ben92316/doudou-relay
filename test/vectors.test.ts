// 以 protocol/vectors/ 共用測試向量驗證 TypeScript 實作（韌體 C 端驗證同一組向量）。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { bytesToHex, hexToBytes, td, te } from "../src/protocol/bytes";
import {
  canonicalRequest,
  decryptDeviceSecret,
  encryptDeviceSecret,
  importHmacKey,
  importKek,
  signRequest,
  signTurn,
  turnSigMessage,
  verifyRequest,
  verifyTurn,
} from "../src/protocol/crypto";
import { parseEnvelope } from "../src/protocol/envelope";
import { frame, parseResponse, RESP_MAGIC, TlvWriter, T_AUDIO, T_META, T_TRAILER } from "../src/protocol/tlv";
import { stripMp3Headers, stripMp3HeadersStream } from "../src/protocol/mp3";
import { SentenceSplitter, splitSentences } from "../src/protocol/sentence";
import { billableSec, lowBalanceWarn } from "../src/protocol/billing";

const V = (name: string) => JSON.parse(readFileSync(new URL(`../protocol/vectors/${name}`, import.meta.url), "utf8"));

describe("request_signature", () => {
  const v = V("request_signature.json");
  for (const c of v.cases) {
    it(`${c.method} ${c.path}`, async () => {
      const key = await importHmacKey(hexToBytes(v.device_secret_hex));
      const input = { method: c.method, path: c.path, timestamp: c.timestamp, nonce: c.nonce, body: hexToBytes(c.body_hex) };
      expect(await canonicalRequest(input)).toBe(c.canonical);
      expect(await signRequest(key, input)).toBe(c.signature);
      expect(await verifyRequest(key, input, c.signature)).toBe(true);
      const bad = c.signature.slice(0, -1) + (c.signature.endsWith("0") ? "1" : "0");
      expect(await verifyRequest(key, input, bad)).toBe(false);
    });
  }
});

describe("request_envelope", () => {
  for (const c of V("request_envelope.json").cases) {
    it(c.name, () => {
      const r = parseEnvelope(hexToBytes(c.hex));
      if (c.valid) {
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(td.decode(r.value.context)).toBe(c.context_json);
        expect(bytesToHex(r.value.wav)).toBe(c.wav_hex);
        expect(r.value.pcmBytes).toBe(c.pcm_bytes);
      } else {
        expect(r).toEqual({ ok: false, error: c.error });
      }
    });
  }
});

describe("response_tlv", () => {
  for (const c of V("response_tlv.json").cases) {
    it(c.name, () => {
      const r = parseResponse(hexToBytes(c.hex));
      expect(r.error).toBe(c.valid ? undefined : c.error);
      const got = r.events.map((e) => ({ type: e.type, payload_hex: bytesToHex(e.payload) }));
      expect(got).toEqual(c.events);
    });
  }

  it("TlvWriter 產生 normal_turn 相同位元組", async () => {
    const c = V("response_tlv.json").cases.find((x: { name: string }) => x.name === "normal_turn");
    const ev = c.events as { type: number; payload_hex: string }[];
    const ts = new TransformStream<Uint8Array, Uint8Array>();
    const w = new TlvWriter(ts.writable.getWriter());
    const chunks: Uint8Array[] = [];
    const reading = (async () => {
      for await (const ch of ts.readable as unknown as AsyncIterable<Uint8Array>) chunks.push(ch);
    })();
    await w.meta(JSON.parse(td.decode(hexToBytes(ev[0]!.payload_hex))));
    await w.audio(hexToBytes(ev[1]!.payload_hex));
    await w.audio(hexToBytes(ev[2]!.payload_hex));
    await w.trailer(JSON.parse(td.decode(hexToBytes(ev[3]!.payload_hex))));
    await reading;
    const all = bytesToHex(new Uint8Array(chunks.flatMap((x) => [...x])));
    // writer 不送 0 長度心跳，故與向量差一個空 AUDIO 封包
    const expected =
      bytesToHex(RESP_MAGIC) +
      bytesToHex(frame(T_META, hexToBytes(ev[0]!.payload_hex))) +
      bytesToHex(frame(T_AUDIO, hexToBytes(ev[1]!.payload_hex))) +
      bytesToHex(frame(T_AUDIO, hexToBytes(ev[2]!.payload_hex))) +
      bytesToHex(frame(T_TRAILER, hexToBytes(ev[3]!.payload_hex)));
    expect(all).toBe(expected);
    expect(w.audioBytes).toBe(hexToBytes(ev[1]!.payload_hex).length + hexToBytes(ev[2]!.payload_hex).length);
  });
});

describe("turn_sig", () => {
  const v = V("turn_sig.json");
  for (const [i, c] of v.cases.entries()) {
    it(`case ${i}`, async () => {
      const key = await importHmacKey(hexToBytes(v.turn_sig_key_hex));
      expect(turnSigMessage(c)).toBe(c.message);
      expect(await signTurn(key, c)).toBe(c.sig);
      expect(await verifyTurn(key, c, c.sig)).toBe(true);
      expect(await verifyTurn(key, { ...c, a: c.a + "x" }, c.sig)).toBe(false);
      expect(await verifyTurn(key, c, "not base64!!")).toBe(false);
    });
  }
});

describe("billing", () => {
  for (const c of V("billing.json").cases) {
    it(`${c.stt_sec}s + ${c.mp3_bytes}B`, () => {
      const b = billableSec(c.stt_sec, c.mp3_bytes);
      expect(b).toBe(c.billable_sec);
      expect(lowBalanceWarn(c.initial_balance_sec, b)).toBe(c.low_balance_warn);
    });
  }
});

describe("mp3_strip", () => {
  for (const c of V("mp3_strip.json").cases) {
    it(c.name, async () => {
      expect(bytesToHex(stripMp3Headers(hexToBytes(c.input_hex)))).toBe(c.expected_hex);
      // 串流版：每次 7 bytes 餵入
      const input = hexToBytes(c.input_hex);
      const ts = stripMp3HeadersStream();
      const wr = ts.writable.getWriter();
      const out: number[] = [];
      const reading = (async () => {
        for await (const ch of ts.readable as unknown as AsyncIterable<Uint8Array>) out.push(...ch);
      })();
      for (let o = 0; o < input.length; o += 7) await wr.write(input.slice(o, o + 7));
      await wr.close();
      await reading;
      expect(bytesToHex(new Uint8Array(out))).toBe(c.expected_hex);
    });
  }
});

describe("sentence_split", () => {
  for (const c of V("sentence_split.json").cases) {
    it(JSON.stringify(c.input), () => {
      expect(splitSentences(c.input)).toEqual(c.expected);
      // 串流：逐字元餵入結果須相同
      const s = new SentenceSplitter();
      const got: string[] = [];
      for (const ch of Array.from(c.input as string)) got.push(...s.push(ch));
      got.push(...s.end());
      expect(got).toEqual(c.expected);
    });
  }
});

describe("device_secret_enc", () => {
  it("AES-GCM round trip，AAD 綁定 device_id", async () => {
    const kek = await importKek(crypto.getRandomValues(new Uint8Array(32)));
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const enc = await encryptDeviceSecret(kek, "dev-a", secret);
    expect(bytesToHex(await decryptDeviceSecret(kek, "dev-a", enc))).toBe(bytesToHex(secret));
    await expect(decryptDeviceSecret(kek, "dev-b", enc)).rejects.toThrow();
  });
});

void te;
