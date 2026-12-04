#!/usr/bin/env python3
"""
豆豆協定測試向量產生器（獨立 Python 參考實作）。

用法： python3 -I protocol/gen_vectors.py   （於 repo 根目錄執行，輸出至 protocol/vectors/）

此檔刻意不共用 TypeScript / C 任何程式碼，作為兩端實作的第三方對照。
所有金鑰皆為「測試用固定值」，絕不可用於正式環境。
"""
import base64
import hashlib
import hmac
import json
import math
import os
import struct

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "vectors")

# ---------- 測試用固定金鑰（公開，僅供測試） ----------
DEVICE_SECRET_HEX = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
TURN_SIG_KEY_HEX = "f0e0d0c0b0a090807060504030201000ffeeddccbbaa99887766554433221100"
DEVICE_ID = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b"


def dump(name, obj):
    path = os.path.join(OUT, name)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print("wrote", path)


def js_stringify(v):
    """等同 JavaScript JSON.stringify（緊湊、非 ASCII 不跳脫）。"""
    return json.dumps(v, ensure_ascii=False, separators=(",", ":"))


# ---------- 1. 請求簽章 ----------
def request_signature(secret_hex, method, path, ts, nonce, body: bytes):
    canonical = "\n".join([method, path, str(ts), nonce, hashlib.sha256(body).hexdigest()])
    sig = hmac.new(bytes.fromhex(secret_hex), canonical.encode(), hashlib.sha256).hexdigest()
    return canonical, sig


def gen_request_signature():
    cases = []
    inputs = [
        ("GET", "/v1/device/status", 1796345700, "0011223344556677", b""),
        ("GET", "/v1/ota/firmware/1.2.0", 1796345701, "a1b2c3d4e5f60718", b""),
        ("POST", "/v1/device/consent", 1796345702, "deadbeefcafebabe",
         js_stringify({"consent_version": "2026.12.01", "agreed": True}).encode()),
        ("POST", "/v1/report", 1796345703, "0102030405060708",
         js_stringify({"u": "你好", "a": "嗨！我是豆豆。", "mode": "normal", "ts": 1796345600,
                       "sig": "AAAA"}).encode()),
    ]
    for method, path, ts, nonce, body in inputs:
        canonical, sig = request_signature(DEVICE_SECRET_HEX, method, path, ts, nonce, body)
        cases.append({
            "method": method, "path": path, "timestamp": ts, "nonce": nonce,
            "body_hex": body.hex(),
            "body_sha256": hashlib.sha256(body).hexdigest(),
            "canonical": canonical,
            "signature": sig,
        })
    dump("request_signature.json", {"device_secret_hex": DEVICE_SECRET_HEX, "cases": cases})


# ---------- 2. 請求封裝 ----------
def wav_bytes(samples):
    pcm = b"".join(struct.pack("<h", s) for s in samples)
    hdr = b"RIFF" + struct.pack("<I", 36 + len(pcm)) + b"WAVE"
    hdr += b"fmt " + struct.pack("<IHHIIHH", 16, 1, 1, 16000, 32000, 2, 16)
    hdr += b"data" + struct.pack("<I", len(pcm))
    return hdr + pcm


def envelope(ctx: bytes, wav: bytes, magic=b"DQ", ver=1, flags=0, ctx_len=None):
    n = len(ctx) if ctx_len is None else ctx_len
    return magic + bytes([ver, flags]) + struct.pack(">I", n) + ctx + wav


def gen_request_envelope():
    ctx_obj = {
        "pet_persona": "doudou",
        "history": [
            {"u": "大象為什麼鼻子那麼長？", "a": "因為大象的鼻子就像手一樣。", "mode": "normal",
             "ts": 1796345700, "sig": "c2lnMQ=="},
        ],
    }
    ctx = js_stringify(ctx_obj).encode()
    wav = wav_bytes([0, 1000, -1000, 32767, -32768, 0, 12, -12])
    valid = envelope(ctx, wav)
    cases = [{
        "name": "valid_basic", "valid": True, "hex": valid.hex(),
        "context_json": ctx.decode(), "wav_hex": wav.hex(), "pcm_bytes": 16,
    }]
    empty_ctx = js_stringify({"pet_persona": "bobo", "history": []}).encode()
    cases.append({
        "name": "valid_empty_history", "valid": True,
        "hex": envelope(empty_ctx, wav_bytes([])).hex(),
        "context_json": empty_ctx.decode(), "wav_hex": wav_bytes([]).hex(), "pcm_bytes": 0,
    })
    cases += [
        {"name": "bad_magic", "valid": False, "error": "BAD_MAGIC",
         "hex": envelope(ctx, wav, magic=b"DX").hex()},
        {"name": "bad_version", "valid": False, "error": "BAD_VERSION",
         "hex": envelope(ctx, wav, ver=2).hex()},
        {"name": "ctx_len_zero", "valid": False, "error": "BAD_CTX_LEN",
         "hex": envelope(b"", wav, ctx_len=0).hex()},
        {"name": "ctx_len_over_4096", "valid": False, "error": "BAD_CTX_LEN",
         "hex": envelope(ctx, wav, ctx_len=4097).hex()},
        {"name": "ctx_len_past_end", "valid": False, "error": "TRUNCATED",
         "hex": envelope(ctx, b"", ctx_len=len(ctx) + 10).hex()},
        {"name": "wav_bad_rate", "valid": False, "error": "BAD_WAV",
         "hex": envelope(ctx, wav[:24] + struct.pack("<I", 8000) + wav[28:]).hex()},
        {"name": "wav_truncated_header", "valid": False, "error": "BAD_WAV",
         "hex": envelope(ctx, wav[:20]).hex()},
    ]
    dump("request_envelope.json", {"cases": cases})


# ---------- 3. 回應 TLV ----------
def tlv(t, payload: bytes):
    return bytes([t]) + struct.pack(">I", len(payload)) + payload


def gen_response_tlv():
    meta = {"turn_id": "trn_01TEST", "emotion": "happy", "mode": "english", "keep_listening": True,
            "flashcard": {"word": "Elephant", "phonetic": "/ˈel.ɪ.fənt/", "zh": "大象",
                          "icon_id": "animal_elephant"},
            "story_state": None, "safety_triggered": False}
    trailer = {"turn_id": "trn_01TEST", "u": "我們來練英文", "a": "好呀！我們先學 Elephant，大象。",
               "mode": "english", "ts": 1796345760, "sig": "c2ln", "store": True,
               "billing": {"mode": "credit", "billed_sec": 20, "low_balance_warn": False}}
    a1 = bytes(range(0, 200))
    a2 = bytes([0xFF, 0xF3, 0x48, 0xC0]) + bytes(140)
    head = b"DD\x02"
    meta_b = js_stringify(meta).encode()
    trl_b = js_stringify(trailer).encode()

    def events(*evs):
        return [{"type": t, "payload_hex": p.hex()} for t, p in evs]

    cases = []
    s = head + tlv(1, meta_b) + tlv(2, a1) + tlv(2, b"") + tlv(2, a2) + tlv(3, trl_b)
    cases.append({"name": "normal_turn", "valid": True, "hex": s.hex(),
                  "events": events((1, meta_b), (2, a1), (2, a2), (3, trl_b)),
                  "note": "AUDIO 長度 0 為心跳，不產生事件"})

    s = head + tlv(1, meta_b) + tlv(0x7E, b"future-ext") + tlv(2, a1) + tlv(3, trl_b)
    cases.append({"name": "unknown_type_skipped", "valid": True, "hex": s.hex(),
                  "events": events((1, meta_b), (2, a1), (3, trl_b))})

    err = js_stringify({"code": "BYOK_KEY_INVALID", "provider": "groq"}).encode()
    s = head + tlv(4, err)
    cases.append({"name": "error_only", "valid": True, "hex": s.hex(), "events": events((4, err))})

    s = b"DE\x02" + tlv(1, meta_b)
    cases.append({"name": "bad_magic", "valid": False, "error": "BAD_MAGIC", "hex": s.hex(), "events": []})

    s = b"DD\x01" + tlv(1, meta_b)
    cases.append({"name": "bad_version", "valid": False, "error": "BAD_VERSION", "hex": s.hex(), "events": []})

    big = b"{" + b" " * 4095 + b"}"  # 4097 bytes
    s = head + bytes([1]) + struct.pack(">I", len(big)) + big
    cases.append({"name": "meta_too_large", "valid": False, "error": "FRAME_TOO_LARGE",
                  "hex": s.hex(), "events": []})

    s = head + bytes([0x7E]) + struct.pack(">I", 65537)
    cases.append({"name": "unknown_too_large", "valid": False, "error": "FRAME_TOO_LARGE",
                  "hex": s.hex(), "events": []})

    s = head + tlv(1, meta_b) + tlv(2, a1)[:50]
    cases.append({"name": "truncated_mid_audio", "valid": False, "error": "TRUNCATED",
                  "hex": s.hex(), "events": events((1, meta_b)),
                  "note": "串流中途結束：已完整收到的事件仍需送出；AUDIO 可能已部分送出（不列入比對）"})

    dump("response_tlv.json", {"limits": {"meta": 4096, "audio": 65536, "trailer": 8192, "error": 1024,
                                          "unknown": 65536}, "cases": cases})


# ---------- 4. turn_sig ----------
def turn_sig(key_hex, device_id, ts, u, a, mode):
    msg = js_stringify([device_id, ts, u, a, mode])
    return msg, base64.b64encode(hmac.new(bytes.fromhex(key_hex), msg.encode(), hashlib.sha256).digest()).decode()


def gen_turn_sig():
    inputs = [
        (DEVICE_ID, 1796345760, "我們來練英文", "好呀！我們先學 Elephant，大象。", "english"),
        (DEVICE_ID, 1796345700, "大象為什麼鼻子那麼長？", "因為大象的鼻子就像手一樣…", "normal"),
        (DEVICE_ID, 1796345800, 'He said "hi"\\', "line1\nline2\ttab", "story"),
        (DEVICE_ID, 1796345900, "控制字元\u0001\u001f", "emoji 🐶 ok", "normal"),
        (DEVICE_ID, 1796346000, "", "", "normal"),
    ]
    cases = []
    for d, ts, u, a, m in inputs:
        msg, sig = turn_sig(TURN_SIG_KEY_HEX, d, ts, u, a, m)
        cases.append({"device_id": d, "ts": ts, "u": u, "a": a, "mode": m, "message": msg, "sig": sig})
    dump("turn_sig.json", {"turn_sig_key_hex": TURN_SIG_KEY_HEX, "cases": cases})


# ---------- 5. 計費 ----------
def billable(stt_sec, mp3_bytes):
    tts = mp3_bytes * 8 / 32000
    return int(math.ceil(max(10.0, stt_sec + tts) / 10.0) * 10)


def gen_billing():
    inputs = [
        (4.0, 44000, 120000),   # 4 + 11 = 15 → 20
        (2.0, 12000, 5000),     # 2 + 3 = 5 → 10
        (0.0, 0, 10),           # 0 → 10
        (10.0, 0, 1820),        # 10 → 10；1820-10 = 1810 → 不警告
        (10.0, 4, 1820),        # 10.001 → 20；1800 → 不警告（< 1800 才警告）
        (10.0, 8, 1819),        # 10.002 → 20；1799 → 警告
        (15.0, 160000, 100),    # 15 + 40 = 55 → 60
        (3.5, 26000, 99999),    # 3.5 + 6.5 = 10 → 10
    ]
    cases = []
    for stt, b, init in inputs:
        bs = billable(stt, b)
        cases.append({"stt_sec": stt, "mp3_bytes": b, "initial_balance_sec": init,
                      "billable_sec": bs, "low_balance_warn": (init - bs) < 1800})
    dump("billing.json", {"cases": cases})


# ---------- 6. MP3 檔頭剝除 ----------
BR_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
BR_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
SR = {3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000]}


def mp3_frame(version_bits=2, br_idx=4, sr_idx=2, padding=0, mono=True, payload=b"", crc=False):
    b1 = 0xE0 | (version_bits << 3) | (1 << 1) | (0 if crc else 1)  # layer III；protection bit 0 = 有 CRC
    b2 = (br_idx << 4) | (sr_idx << 2) | (padding << 1)
    b3 = 0xC0 if mono else 0x00
    hdr = bytes([0xFF, b1, b2, b3])
    br = (BR_V1_L3 if version_bits == 3 else BR_V2_L3)[br_idx] * 1000
    sr = SR[version_bits][sr_idx]
    coef = 144 if version_bits == 3 else 72
    length = coef * br // sr + padding
    body = payload + bytes(length - 4 - len(payload))
    return hdr + body


def side_info_len(version_bits, mono):
    if version_bits == 3:
        return 17 if mono else 32
    return 9 if mono else 17


def xing_frame(tag=b"Xing", version_bits=2, mono=True, crc=False):
    pad = (b"\x00\x00" if crc else b"") + bytes(side_info_len(version_bits, mono))  # CRC 2 bytes 在 side info 之前
    return mp3_frame(version_bits=version_bits, mono=mono, payload=pad + tag + b"\x00\x00\x00\x0f", crc=crc)


def id3(size, footer=False):
    ss = bytes([(size >> 21) & 0x7F, (size >> 14) & 0x7F, (size >> 7) & 0x7F, size & 0x7F])
    flags = 0x10 if footer else 0x00
    h = b"ID3\x04\x00" + bytes([flags]) + ss + bytes([0x41]) * size
    if footer:
        h += b"3DI\x04\x00\x10" + ss
    return h


def gen_mp3_strip():
    f1 = mp3_frame(payload=b"\x11\x22")
    f2 = mp3_frame(payload=b"\x33\x44")
    cases = [
        {"name": "plain_frames", "input": f1 + f2, "expected": f1 + f2},
        {"name": "id3_then_frames", "input": id3(30) + f1 + f2, "expected": f1 + f2},
        {"name": "id3_footer", "input": id3(20, footer=True) + f1, "expected": f1},
        {"name": "id3_xing_frames", "input": id3(30) + xing_frame() + f1 + f2, "expected": f1 + f2},
        {"name": "info_frame", "input": xing_frame(b"Info") + f1, "expected": f1},
        {"name": "mpeg1_stereo_xing", "input": xing_frame(version_bits=3, mono=False)
         + mp3_frame(version_bits=3, br_idx=9, sr_idx=0, mono=False, payload=b"\x55"),
         "expected": mp3_frame(version_bits=3, br_idx=9, sr_idx=0, mono=False, payload=b"\x55")},
        {"name": "crc_protected_xing", "input": id3(10) + xing_frame(crc=True) + f1, "expected": f1},
        {"name": "garbage_before_sync", "input": b"\x00\x01\xff\x00" + f1, "expected": f1},
        {"name": "invalid_sync_bitrate15", "input": bytes([0xFF, 0xF3, 0xF8, 0xC0]) + f1, "expected": f1},
        {"name": "no_sync", "input": b"\x00" * 50, "expected": b""},
        {"name": "empty", "input": b"", "expected": b""},
    ]
    # MPEG-1 stereo xing frame 需用合法 bitrate（br_idx=4 → 56kbps 於 V1 L3）
    dump("mp3_strip.json", {"cases": [{"name": c["name"], "input_hex": c["input"].hex(),
                                        "expected_hex": c["expected"].hex()} for c in cases]})


# ---------- 7. 斷句 ----------
def gen_sentence_split():
    cases = [
        ("你好！我是豆豆。你今天好嗎？", ["你好！", "我是豆豆。", "你今天好嗎？"]),
        ("大象很大。牠的鼻子很長", ["大象很大。", "牠的鼻子很長"]),
        ("Hello there! How are you? I am fine.", ["Hello there!", "How are you?", "I am fine."]),
        ("Mr. Smith has 3.5 apples. Dr. Lee too.", ["Mr. Smith has 3.5 apples.", "Dr. Lee too."]),
        ("We live in the U.S. now. Yes!", ["We live in the U.S. now.", "Yes!"]),
        ("Look at www.example.com please.", ["Look at www.example.com please."]),
        ("他說：「好棒！」然後笑了。", ["他說：「好棒！」", "然後笑了。"]),
        ("我們先學 Elephant，大象。Say it: Elephant!", ["我們先學 Elephant，大象。", "Say it: Elephant!"]),
        ("第一行\n第二行", ["第一行", "第二行"]),
        ("Wow!! Really?!", ["Wow!!", "Really?!"]),
        ("  。  ", []),
        ("……", []),
        ("", []),
        ("It costs 1.99 dollars, e.g. cheap.", ["It costs 1.99 dollars, e.g. cheap."]),
        ("真的嗎？？好耶！", ["真的嗎？？", "好耶！"]),
        ("Hello!你好。I am Doudou.我是豆豆。", ["Hello!", "你好。", "I am Doudou.", "我是豆豆。"]),
    ]
    dump("sentence_split.json", {"cases": [{"input": i, "expected": e} for i, e in cases]})


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    gen_request_signature()
    gen_request_envelope()
    gen_response_tlv()
    gen_turn_sig()
    gen_billing()
    gen_mp3_strip()
    gen_sentence_split()
