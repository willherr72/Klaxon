const hostedPrefix = "https://app.t3.codes/threads/";
const chipPrefix = "t3-thread://v2/";

export function isT3ThreadCandidate(raw: string) {
  if (/^t3-thread:/i.test(raw)) return true;
  try {
    const url = new URL(raw);
    return url.hostname === "app.t3.codes" && /^\/threads(?:\/|$)/.test(url.pathname);
  } catch {
    return false;
  }
}

// Copied T3 links encode the two opaque identifiers separately. In a v2 chip
// identifiers are raw, including existing percent escapes inside child IDs.
export function t3ThreadUrl(raw: string): string | undefined {
  if (raw.length > 4096) return undefined;
  const hosted = raw.startsWith(hostedPrefix);
  if (!hosted && !raw.startsWith(chipPrefix)) return undefined;
  const parts = raw.slice((hosted ? hostedPrefix : chipPrefix).length).split("/");
  if (parts.length !== 2) return undefined;
  const encoded: string[] = [];
  try {
    for (const part of parts) {
      const id = hosted ? decodeURIComponent(part) : part;
      let layer = id;
      while (true) {
        if (!/^[\p{L}\p{N}\p{M}_.:%~!'()*-]+$/u.test(layer) || layer === "." || layer === "..") return undefined;
        if (!layer.includes("%")) break;
        layer = decodeURIComponent(layer);
      }
      encoded.push(encodeURIComponent(id).replace(/[.!~*'()]/g, ch =>
        "%" + ch.charCodeAt(0).toString(16).toUpperCase()));
    }
  } catch {
    return undefined;
  }
  const result = hostedPrefix + encoded.join("/");
  return result.length <= 4096 && (!hosted || raw === result) ? result : undefined;
}
