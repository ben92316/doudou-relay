export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
export const httpError = (status: number, code: string) => json({ error: code }, status);
export const now = () => Math.floor(Date.now() / 1000);
