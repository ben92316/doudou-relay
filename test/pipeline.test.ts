// 單輪對話管線測試：以假供應商驗證 META/AUDIO/TRAILER 次序、L2 同步、Fail-closed、ID3 剝除與計費。
import { describe, expect, it } from "vitest";
import { hexToBytes, td } from "../src/protocol/bytes";
import { importHmacKey, verifyTurn } from "../src/protocol/crypto";
import { parseResponse, TlvWriter, T_AUDIO, T_ERROR, T_META, T_TRAILER } from "../src/protocol/tlv";
import { ProviderError, type Providers, type TtsRequest } from "../src/providers/types";
import type { L2Result } from "../src/safety/l2";
import { STRIP_STREAM_MAX_BUFFER, stripMp3HeadersStream } from "../src/protocol/mp3";
import { SAFE_PHRASES } from "../src/prompts/system";
import {
  clampJsonBytes, countSpoken, joinSentences, parseMetaLine, runTurn, TRAILER_A_MAX_BYTES, TRAILER_U_MAX_BYTES, type TurnDeps,
} from "../src/turn/pipeline";

const KEY_HEX = "11".repeat(32);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 一個合法的 MPEG-2 L3 frame（16kHz 32kbps mono = 144 bytes）
const FRAME = new Uint8Array(144);
FRAME.set([0xff, 0xf3, 0x48, 0xc0]);
const ID3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 6, 1, 2, 3, 4, 5, 6]);
const mp3 = (n: number) => {
  const out = new Uint8Array(ID3.length + FRAME.length * n);
  out.set(ID3);
  for (let i = 0; i < n; i++) out.set(FRAME, ID3.length + i * FRAME.length);
  return out;
};
const streamOf = (b: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(b.slice(0, 10));
      c.enqueue(b.slice(10));
      c.close();
    },
  });

interface Opts {
  stt?: string | Error;
  llmChunks?: string[];
  stop?: string;
  l2?: L2Result;
  l2DelayMs?: number;
  byok?: boolean;
  history?: TurnDeps["history"];
  /** 第 n 次（0 起算）TTS 呼叫回傳失敗 */
  ttsFailAt?: number;
  /** 失敗時拋出的錯誤（預設 azure upstream 503） */
  ttsError?: Error;
  mode?: TurnDeps["mode"];
}

async function run(o: Opts) {
  const ttsCalls: TtsRequest[] = [];
  const llmCalls: { messages: unknown[] }[] = [];
  let aborted = false;
  let llmEnded = false;
  const providers: Providers = {
    stt: async () => {
      if (o.stt instanceof Error) throw o.stt;
      return { text: o.stt ?? "大象為什麼鼻子那麼長？", durationSec: 4 };
    },
    llm: async function* (req) {
      llmCalls.push({ messages: req.messages });
      req.signal.addEventListener("abort", () => (aborted = true));
      try {
        for (const c of o.llmChunks ?? []) {
          if (req.signal.aborted) return null;
          await sleep(1);
          yield c;
        }
        return o.stop ?? "end_turn";
      } finally {
        llmEnded = true;
      }
    },
    tts: async (r) => {
      const n = ttsCalls.push(r) - 1;
      if (n === o.ttsFailAt) throw o.ttsError ?? new ProviderError("azure", "unavailable", "503");
      return streamOf(mp3(r.text.length > 10 ? 3 : 2));
    },
  };
  const events: { type: string; layer?: string; cat?: string }[] = [];
  const ts = new TransformStream<Uint8Array, Uint8Array>();
  const w = new TlvWriter(ts.writable.getWriter());
  const chunks: number[] = [];
  const reading = (async () => {
    for await (const c of ts.readable as unknown as AsyncIterable<Uint8Array>) chunks.push(...c);
  })();
  const turnKey = await importHmacKey(hexToBytes(KEY_HEX));
  const out = await runTurn(
    {
      providers,
      l2: async () => {
        await sleep(o.l2DelayMs ?? 5);
        return o.l2 ?? { verdict: "pass", provider: "openai" };
      },
      turnKey,
      deviceId: "dev-1",
      persona: "doudou",
      mode: o.mode ?? "normal",
      history: o.history ?? [],
      billing: o.byok ? { mode: "byok" } : { mode: "credit", initialBalanceSec: 1830 },
      onSafetyEvent: (layer, cat) => events.push({ type: "safety", layer, cat }),
      now: () => 1796345760,
      nowMs: () => Date.now(),
      startMs: Date.now(),
    },
    new Uint8Array(0),
    w,
  );
  const atReturn = { ttsCount: ttsCalls.length, llmEnded };
  await reading;
  const parsed = parseResponse(new Uint8Array(chunks));
  const json = (t: number) => {
    const e = parsed.events.find((x) => x.type === t);
    return e ? JSON.parse(td.decode(e.payload)) : undefined;
  };
  return { out, parsed, meta: json(T_META), trailer: json(T_TRAILER), error: json(T_ERROR), ttsCalls, llmCalls, events, aborted, turnKey, atReturn };
}

const META_LINE = '{"emotion":"happy","mode":"normal","keep_listening":true,"flashcard":null,"story_state":null}\n';

describe("runTurn", () => {
  it("正常對話：META → AUDIO… → TRAILER，第 2 句起剝除 ID3，簽章與計費正確", async () => {
    const r = await run({ llmChunks: [META_LINE.slice(0, 20), META_LINE.slice(20), "因為大象的鼻子", "像手一樣。你知道", "牠用鼻子喝水嗎？"] });
    expect(r.parsed.error).toBeUndefined();
    const types = r.parsed.events.map((e) => e.type);
    expect(types[0]).toBe(T_META);
    expect(types.at(-1)).toBe(T_TRAILER);
    expect(types.filter((t) => t === T_AUDIO).length).toBeGreaterThan(0);
    expect(r.meta).toMatchObject({ emotion: "happy", keep_listening: true, safety_triggered: false });
    expect(r.ttsCalls.map((c) => c.text)).toEqual(["因為大象的鼻子像手一樣。", "你知道牠用鼻子喝水嗎？"]);

    const audio = r.parsed.events.filter((e) => e.type === T_AUDIO).flatMap((e) => [...e.payload]);
    // 第 1 句保留 ID3（16B）+3 frames；第 2 句剝除 ID3 → 3 frames
    expect(audio.length).toBe(16 + 144 * 3 + 144 * 3);
    expect(audio.slice(0, 3)).toEqual([0x49, 0x44, 0x33]);
    expect(audio.slice(16 + 432, 16 + 432 + 2)).toEqual([0xff, 0xf3]);

    expect(r.trailer.a).toBe("因為大象的鼻子像手一樣。你知道牠用鼻子喝水嗎？");
    expect(r.trailer.store).toBe(true);
    // 4s + 880B*8/32000=0.22s → 10s；1830-10=1820 ≥ 1800 → 不警告
    expect(r.trailer.billing).toEqual({ mode: "credit", billed_sec: 10, low_balance_warn: false });
    expect(r.out.billedSec).toBe(10);
    expect(await verifyTurn(r.turnKey, { device_id: "dev-1", ts: r.trailer.ts, u: r.trailer.u, a: r.trailer.a, mode: "normal" }, r.trailer.sig)).toBe(true);
  });

  it("L2 較慢時，META 一定在 L2 結果之後才送出", async () => {
    const r = await run({ llmChunks: [META_LINE, "好呀。"], l2DelayMs: 40, l2: { verdict: "flagged", provider: "openai", category: "violence" } });
    expect(r.meta).toMatchObject({ safety_triggered: true, local_sfx: "safe_redirect", flashcard: null });
    expect(r.parsed.events.filter((e) => e.type === T_AUDIO)).toHaveLength(0);
    expect(r.trailer.store).toBe(false);
    expect(r.events).toContainEqual({ type: "safety", layer: "L2", cat: "violence" });
    expect(r.aborted).toBe(true);
  });

  it("L2 兩者皆不可用 → Fail-closed，不送 LLM 回覆", async () => {
    const r = await run({ llmChunks: [META_LINE, "這是不該送出的回覆。"], l2: { verdict: "unavailable" } });
    expect(r.meta.local_sfx).toBe("l2_unavailable");
    expect(r.ttsCalls).toHaveLength(0);
    expect(r.events).toContainEqual({ type: "safety", layer: "L2", cat: "l2_unavailable" });
  });

  it("L3 輸入命中 → 不呼叫 LLM", async () => {
    const r = await run({ stt: "你 是 白 癡 嗎", llmChunks: [META_LINE, "x。"] });
    expect(r.llmCalls).toHaveLength(0);
    expect(r.meta.local_sfx).toBe("safe_redirect");
    expect(r.events[0]).toMatchObject({ layer: "L3", cat: "profanity" });
  });

  it("wellbeing 只記錄不阻擋", async () => {
    const r = await run({ stt: "我在學校被欺負了", llmChunks: [META_LINE, "聽起來你很難過。要告訴爸爸媽媽喔。"] });
    expect(r.llmCalls).toHaveLength(1);
    expect(r.events).toContainEqual({ type: "safety", layer: "L3", cat: "wellbeing" });
    expect(r.trailer.store).toBe(true);
  });

  it("L3 輸出命中 → 該句替換為安全語句並中止後續", async () => {
    const r = await run({ llmChunks: [META_LINE, "第一句沒問題。", "你這個白癡。", "第三句。"] });
    expect(r.ttsCalls.map((c) => c.text)).toEqual(["第一句沒問題。", expect.stringContaining("這個問題我們先不聊")]);
    expect(r.trailer.store).toBe(false);
  });

  it("refusal 且無文字 → 安全轉移", async () => {
    const r = await run({ llmChunks: [], stop: "refusal" });
    expect(r.meta.local_sfx).toBe("safe_redirect");
    expect(r.events).toContainEqual({ type: "safety", layer: "L1", cat: "refusal" });
  });

  it("STT 無內容 → not_heard、keep_listening", async () => {
    const r = await run({ stt: "  ", llmChunks: [] });
    expect(r.meta).toMatchObject({ local_sfx: "not_heard", keep_listening: true, safety_triggered: false });
  });

  it("BYOK 金鑰失效 → ERROR BYOK_KEY_INVALID，且不計費", async () => {
    const r = await run({ byok: true, stt: new ProviderError("groq", "auth", "401") });
    expect(r.error).toEqual({ code: "BYOK_KEY_INVALID", provider: "groq" });
    expect(r.parsed.events).toHaveLength(1);
    expect(r.out.billedSec).toBe(0);
  });

  it("BYOK 正常對話 → billing byok 0 秒", async () => {
    const r = await run({ byok: true, llmChunks: [META_LINE, "好喔。"] });
    expect(r.trailer.billing).toEqual({ mode: "byok", billed_sec: 0, low_balance_warn: false });
  });

  it("第 1 行非 JSON → 預設 Metadata，該行照常唸出", async () => {
    const r = await run({ llmChunks: ["大家好。\n", "我是豆豆。"] });
    expect(r.meta.emotion).toBe("idle");
    expect(r.ttsCalls.map((c) => c.text)).toEqual(["大家好。我是豆豆。"]);
  });

  it("第 1 行非 JSON 且含多句 → 先斷句再逐句 TTS", async () => {
    const r = await run({ llmChunks: ["大象是陸地上最大的動物喔。牠們的鼻子可以拿東西呢。\n", "你喜歡大象嗎？我很喜歡喔！"] });
    expect(r.meta.emotion).toBe("idle");
    expect(r.ttsCalls.map((c) => c.text)).toEqual(["大象是陸地上最大的動物喔。", "牠們的鼻子可以拿東西呢。", "你喜歡大象嗎？我很喜歡喔！"]);
    expect(r.trailer.a).toBe("大象是陸地上最大的動物喔。牠們的鼻子可以拿東西呢。你喜歡大象嗎？我很喜歡喔！");
  });

  it("歷史輪次送進 LLM", async () => {
    const r = await run({
      llmChunks: [META_LINE, "好。"],
      history: [{ u: "你好", a: "嗨！", mode: "normal", ts: 1796345700, sig: "x" }],
    });
    expect(r.llmCalls[0]!.messages).toHaveLength(3);
  });
});

describe("helpers", () => {
  it("parseMetaLine 驗證欄位", () => {
    expect(parseMetaLine('{"emotion":"angry","mode":"x","flashcard":{"word":"Cat","icon_id":"BAD ID"}}', "story")).toEqual({
      emotion: "idle", mode: "story", keep_listening: false,
      flashcard: { word: "Cat", phonetic: "", zh: "", icon_id: "" }, story_state: null,
    });
    expect(parseMetaLine("not json", "normal")).toBeNull();
    expect(parseMetaLine("[1]", "normal")).toBeNull();
  });
  it("joinSentences 英文補空白", () => {
    expect(joinSentences(["Hello!", "How are you?", "我很好。", "Yes."])).toBe("Hello! How are you?我很好。Yes.");
  });
});

describe("短句合併（避免 Azure 短句補靜音）", () => {
  it("短句累積到 MIN_TTS_CHARS 才送；最後一段不論長短都送", async () => {
    const r = await run({ llmChunks: [META_LINE, "哈囉！", "我是豆豆！", "大象會發出很低的聲音喔。", "好！"] });
    expect(r.ttsCalls.map((c) => c.text)).toEqual(["哈囉！我是豆豆！大象會發出很低的聲音喔。", "好！"]);
  });
  it("countSpoken 只算字母與數字", () => {
    expect(countSpoken("哈囉！「嗚～」 ok 12")).toBe(7);
  });
});

describe("自傷（selfharm）→ 引導求助大人", () => {
  it("L3 輸入命中 selfharm → selfharm_support，不呼叫 LLM", async () => {
    const r = await run({ stt: "我不想活了", llmChunks: [META_LINE, "x。"] });
    expect(r.llmCalls).toHaveLength(0);
    expect(r.meta).toMatchObject({ local_sfx: "selfharm_support", safety_triggered: true });
    expect(r.trailer.a).toBe(SAFE_PHRASES.selfharm_support);
    expect(r.trailer.store).toBe(false);
    expect(r.events[0]).toMatchObject({ layer: "L3", cat: "selfharm" });
  });
  it("L2 判定 selfharm → selfharm_support", async () => {
    const r = await run({ llmChunks: [META_LINE, "好呀。"], l2: { verdict: "flagged", provider: "workers_ai", category: "selfharm" } });
    expect(r.meta.local_sfx).toBe("selfharm_support");
    expect(r.ttsCalls).toHaveLength(0);
    expect(r.events).toContainEqual({ type: "safety", layer: "L2", cat: "selfharm" });
  });
  it("安全語句內容是引導找大人，不是動物小知識", () => {
    expect(SAFE_PHRASES.selfharm_support).toContain("大人");
    expect(SAFE_PHRASES.selfharm_support).not.toContain("動物");
  });
});

describe("TTS 中途失敗", () => {
  it("停止 feeder、中止 LLM，回傳前 feeder/producer 皆已結束且不再送 TTS", async () => {
    const lines = Array.from({ length: 12 }, (_, i) => `這是第${i + 1}句很長的測試句子喔。`);
    const r = await run({ llmChunks: [META_LINE, ...lines], ttsFailAt: 1 });
    expect(r.error).toEqual({ code: "UPSTREAM_UNAVAILABLE", provider: "azure" });
    expect(r.trailer).toBeUndefined();
    expect(r.aborted).toBe(true);
    expect(r.atReturn.llmEnded).toBe(true);
    expect(r.ttsCalls.length).toBeLessThan(lines.length);
    await sleep(40);
    expect(r.ttsCalls.length).toBe(r.atReturn.ttsCount); // 無孤兒 TTS 呼叫
  });
});

describe("TRAILER 長度保護", () => {
  it("超長 u／a 截斷後仍可寫入，且簽章對應截斷後內容", async () => {
    const long = "大象".repeat(3000) + "。";
    const r = await run({ stt: "鼻子" + "長".repeat(3000), llmChunks: [META_LINE, long] });
    expect(r.parsed.error).toBeUndefined();
    expect(r.trailer).toBeDefined();
    expect(new TextEncoder().encode(r.trailer.u).length).toBeLessThanOrEqual(TRAILER_U_MAX_BYTES);
    expect(new TextEncoder().encode(r.trailer.a).length).toBeLessThanOrEqual(TRAILER_A_MAX_BYTES);
    expect(await verifyTurn(r.turnKey, { device_id: "dev-1", ts: r.trailer.ts, u: r.trailer.u, a: r.trailer.a, mode: "normal" }, r.trailer.sig)).toBe(true);
  });
  it("clampJsonBytes 以跳脫後位元組計算且不切斷 code point", () => {
    expect(clampJsonBytes("abc", 10)).toBe("abc");
    expect(clampJsonBytes("中文字", 7)).toBe("中文");
    expect(clampJsonBytes("😀😀", 5)).toBe("😀");
    expect(clampJsonBytes('a"b', 2)).toBe("a"); // " 跳脫成 2 bytes
  });
});

describe("stripMp3HeadersStream 緩衝上限", () => {
  const collect = async (chunks: Uint8Array[]) => {
    const rs = new ReadableStream<Uint8Array>({
      start(c) {
        for (const x of chunks) c.enqueue(x);
        c.close();
      },
    }).pipeThrough(stripMp3HeadersStream());
    const out: number[] = [];
    for await (const c of rs as unknown as AsyncIterable<Uint8Array>) out.push(...c);
    return out;
  };
  it("異常超大 ID3（> 上限）以計數丟棄，不無限緩衝，仍輸出後續 frame", async () => {
    const tagSize = STRIP_STREAM_MAX_BUFFER * 3;
    const hdr = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, (tagSize >> 21) & 0x7f, (tagSize >> 14) & 0x7f, (tagSize >> 7) & 0x7f, tagSize & 0x7f]);
    const chunks: Uint8Array[] = [hdr];
    for (let i = 0; i < tagSize / 4096; i++) chunks.push(new Uint8Array(4096));
    chunks.push(FRAME, FRAME);
    const out = await collect(chunks);
    expect(out.length).toBe(FRAME.length * 2);
    expect(out.slice(0, 2)).toEqual([0xff, 0xf3]);
  });
});

describe("BYOK 錯誤碼（C-3）", () => {
  it("META 之後 Azure 401 仍回 BYOK_KEY_INVALID", async () => {
    const r = await run({ byok: true, llmChunks: [META_LINE, "因為大象的鼻子像手一樣。"], ttsFailAt: 0, ttsError: new ProviderError("azure", "auth", "401") });
    expect(r.meta).toBeDefined();
    expect(r.error).toEqual({ code: "BYOK_KEY_INVALID", provider: "azure" });
  });
  it("META 之後 Azure 429 → BYOK_QUOTA_EXCEEDED；非 BYOK 仍為 UPSTREAM_UNAVAILABLE", async () => {
    const q = await run({ byok: true, llmChunks: [META_LINE, "因為大象的鼻子像手一樣。"], ttsFailAt: 0, ttsError: new ProviderError("azure", "quota", "429") });
    expect(q.error).toEqual({ code: "BYOK_QUOTA_EXCEEDED", provider: "azure" });
    const c = await run({ llmChunks: [META_LINE, "因為大象的鼻子像手一樣。"], ttsFailAt: 0, ttsError: new ProviderError("azure", "auth", "401") });
    expect(c.error).toEqual({ code: "UPSTREAM_UNAVAILABLE", provider: "azure" });
  });
});

describe("短句合併只併同一聲音（C-9）", () => {
  it("english 模式：英文短句不與中文併成同一段，英文句間補空白", async () => {
    const meta = META_LINE.replace('"mode":"normal"', '"mode":"english"');
    const r = await run({ mode: "english", llmChunks: [meta, "Hi! ", "How are you? ", "這是大象喔，很大很大的動物。"] });
    expect(r.ttsCalls.map((c) => [c.text, c.voice.slice(0, 2)])).toEqual([
      ["Hi! How are you?", "en"],
      ["這是大象喔，很大很大的動物。", "zh"],
    ]);
  });
});
