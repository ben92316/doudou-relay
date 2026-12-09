// LLM：Anthropic Claude（claude-haiku-5-5），串流。
// 注意：Haiku 5.5 不接受非預設的 temperature（400），故不傳；以 effort=low + 關閉 thinking 壓低延遲。
import Anthropic from "@anthropic-ai/sdk";
import { ProviderError, type Llm } from "./types";

export function claudeLlm(apiKey: string, model: string): Llm {
  const client = new Anthropic({ apiKey, maxRetries: 1, timeout: 20_000 });
  return async function* (req) {
    let stream;
    try {
      stream = client.messages.stream(
        {
          model,
          max_tokens: req.maxTokens,
          thinking: { type: "disabled" },
          output_config: { effort: "low" },
          system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
          messages: req.messages,
        },
        { signal: req.signal },
      );
      for await (const ev of stream) {
        if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") yield ev.delta.text;
      }
      const final = await stream.finalMessage();
      if (req.usage) {
        const u = final.usage;
        req.usage.inputTokens = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        req.usage.outputTokens = u.output_tokens;
      }
      return final.stop_reason;
    } catch (e) {
      if (req.signal.aborted) return null;
      if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError)
        throw new ProviderError("anthropic", "auth", e.message);
      if (e instanceof Anthropic.RateLimitError) throw new ProviderError("anthropic", "quota", e.message);
      if (e instanceof Anthropic.BadRequestError && /credit|billing/i.test(e.message))
        throw new ProviderError("anthropic", "quota", e.message);
      throw new ProviderError("anthropic", "unavailable", e instanceof Error ? e.message : String(e));
    }
  };
}

/** BYOK 驗證：列出模型（不產生費用）。 */
export async function verifyAnthropicKey(apiKey: string): Promise<boolean> {
  const client = new Anthropic({ apiKey, maxRetries: 0, timeout: 8_000 });
  try {
    await client.models.list({ limit: 1 });
    return true;
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return false;
    throw e;
  }
}
