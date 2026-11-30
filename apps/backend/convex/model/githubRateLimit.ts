export function githubRateLimit(headers: Headers): { kind: "rate_limited"; retryAfterMs?: number } {
  const now = Date.now();
  const after = headers.get("retry-after") ?? "";
  const reset = headers.get("x-ratelimit-reset") ?? "";
  const delays: number[] = [];
  if (/^\d+$/.test(after)) delays.push(Number(after) * 1000);
  else if (/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),/.test(after) && Number.isFinite(Date.parse(after))) {
    delays.push(Date.parse(after) - now);
  }
  if (headers.get("x-ratelimit-remaining") === "0" && /^\d+$/.test(reset)) delays.push(Number(reset) * 1000 - now);
  if (!delays.length) return { kind: "rate_limited" };
  const retryAfterMs = Math.min(8.64e15 - now, Math.max(0, ...delays));
  return { kind: "rate_limited", retryAfterMs };
}
