const prefix = "data:text/javascript,";
const decode = decodeURIComponent;

/** The engine admits these exact argv bytes. The ASCII URI characters below need no URL normalization.
 * Keep the whole URL as the ESM identity. Decode its UTF-8 module text exactly once. */
export function nodeDataModuleSource(url: string): string | undefined {
  if (url.length > 4096 || !url.startsWith(prefix)) return undefined;
  const body = url.slice(prefix.length);
  if (/[^A-Za-z0-9._~!$&'()*+,;=:@/%-]/u.test(body)) return undefined;
  try {
    const source = decode(body);
    return source.includes("\0") ? undefined : source;
  } catch { return undefined; }
}
