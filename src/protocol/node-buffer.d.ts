// 最小型別宣告：僅宣告本專案用到的 node:buffer API（避免把整套 @types/node 帶進 Workers 型別環境）。
declare module "node:buffer" {
  export class Buffer extends Uint8Array {
    static from(data: ArrayBufferLike, byteOffset?: number, length?: number): Buffer;
    static from(data: string, encoding: "base64"): Buffer;
    toString(encoding: "base64"): string;
  }
}
