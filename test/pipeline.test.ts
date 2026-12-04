// 單輪對話管線測試：以假供應商驗證 META/AUDIO/TRAILER 次序、L2 同步、Fail-closed、ID3 剝除與計費。
import { describe, expect, it } from "vitest";
import { hexToBytes, td } from "../src/protocol/bytes";
import { importHmacKey, verifyTurn } from "../src/protocol/crypto";
import { parseResponse, TlvWriter, T_AUDIO, T_ERROR, T_META, T_TRAILER } from "../src/protocol/tlv";
import { ProviderError, type Providers, type TtsRequest } from "../src/providers/types";
import type { L2Result } from "../src/safety/l2";
import { joinSentences, parseMetaLine, runTurn, type TurnDeps } from "../src/turn/pipeline";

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
}

async function run(o: Opts) {
  const ttsCalls: TtsRequest[] = [];
  const llmCalls: { messages: unknown[] }[] = [];
  let aborted = false;
  const providers: Providers = {
    stt: async () => {
      if (o.stt instanceof Error) throw o.stt;
      return { text: o.stt ?? "大象為什麼鼻子那麼長？", durationSec: 4 };
    },
    llm: async function* (req) {
      llmCalls.push({ messages: req.messages });
      req.signal.addEventListener("abort", () => (aborted = true));
      for (const c of o.llmChunks ?? []) {
        if (req.signal.aborted) return null;
        await sleep(1);
        yield c;
      }
      return o.stop ?? "end_turn";
    },
    tts: async (r) => {
      ttsCalls.push(r);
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
      mode: "normal",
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
  await reading;
  const parsed = parseResponse(new Uint8Array(chunks));
  const json = (t: number) => {
    const e = parsed.events.find((x) => x.type === t);
    return e ? JSON.parse(td.decode(e.payload)) : undefined;
  };
  return { out, parsed, meta: json(T_META), trailer: json(T_TRAILER), error: json(T_ERROR), ttsCalls, llmCalls, events, aborted, turnKey };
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
    expect(r.ttsCalls.map((c) => c.text)).toEqual(["大家好。", "我是豆豆。"]);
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
