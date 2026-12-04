// 計費（PROTOCOL.md §5）。

export const MP3_BITRATE = 32000;
export const LOW_BALANCE_SEC = 1800;
export const MIN_BALANCE_SEC = 10;

export function ttsSecFromBytes(mp3Bytes: number): number {
  return (mp3Bytes * 8) / MP3_BITRATE;
}

export function billableSec(sttSec: number, mp3Bytes: number): number {
  const total = Math.max(10, sttSec + ttsSecFromBytes(mp3Bytes));
  // 先以 1e-9 容差處理浮點誤差（如 3.5 + 6.5 = 10）
  return Math.ceil(total / 10 - 1e-9) * 10;
}

export function lowBalanceWarn(initialBalanceSec: number, billed: number): boolean {
  return initialBalanceSec - billed < LOW_BALANCE_SEC;
}
