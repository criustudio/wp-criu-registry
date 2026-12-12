import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import https from "node:https";

export class WordPressRequestError extends Error {
  constructor(message: string, readonly status?: number, readonly retryAfterMs?: number) { super(message); }
}

export function retryAfterMilliseconds(value: string | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const milliseconds = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(milliseconds) && milliseconds >= 0 ? milliseconds : undefined;
}

export function parseWordPressResponse(status: number | undefined, retryAfterHeader: string | undefined, text: string) {
  const retryAfter = retryAfterMilliseconds(retryAfterHeader);
  if (status === 429) throw new WordPressRequestError("El alojamiento limitó las solicitudes (HTTP 429). Tailorpress pausará los envíos; no repitas la operación ahora.", 429, retryAfter);
  let parsed: any;
  try { parsed = JSON.parse(text); }
  catch { throw new WordPressRequestError(`WordPress devolvió una respuesta no JSON (HTTP ${status}). Comprueba el resultado antes de reintentar un cambio.`, status, retryAfter); }
  if (!status || status < 200 || status >= 300) throw new WordPressRequestError(typeof parsed?.message === "string" ? parsed.message.replace(/<[^>]*>/g, "").slice(0, 400) : `WordPress rechazó la operación (${status}).`, status, retryAfter);
  return parsed;
}

const denied = new BlockList();
const deniedV6 = new BlockList();
for (const [address, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) denied.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [["::", 3], ["4000::", 2], ["8000::", 1], ["2001::", 32], ["2001:db8::", 32], ["2002::", 16]] as const) deniedV6.addSubnet(address, prefix, "ipv6");
export function publicAddress(address: string) {
  const family = isIP(address);
  return family === 4 ? !denied.check(address, "ipv4") : family === 6 && !deniedV6.check(address, "ipv6");
}
export function normalizeSiteUrl(raw: string) {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash || isIP(url.hostname.replace(/^\[|\]$/g, ""))) throw new Error("Usa la URL pública HTTPS de WordPress.");
  url.pathname = url.pathname.replace(/\/+$/, "") + "/";
  return url.href.replace(/\/$/, "");
}

// Resolve once, reject private answers and pin the socket to the validated address.
// Redirects are deliberately not followed; WordPress must use its canonical URL.
export async function publicJson(url: URL, method: "GET" | "POST", body?: string, headers: Record<string, string> = {}) {
  if (url.protocol !== "https:" || url.username || url.password || url.port) throw new Error("Destino HTTPS inválido.");
  const addresses = await lookup(url.hostname, { all: true });
  if (!addresses.length || addresses.some(item => !publicAddress(item.address))) throw new Error("La web debe resolver a una dirección pública.");
  const chosen = addresses[0];
  return new Promise<any>((resolve, reject) => {
    const request = https.request(url, {
      method, headers: { "Accept": "application/json", "User-Agent": "Acceso-Criu/0.1.0 (+https://mcp.criu.com.co)", ...headers, ...(body ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) } : {}) },
      lookup: ((_host: unknown, options: any, callback: any) => options?.all ? callback(null, [chosen]) : callback(null, chosen.address, chosen.family)) as any,
    }, response => {
      const chunks: Buffer[] = []; let length = 0;
      response.on("data", (chunk: Buffer) => {
        length += chunk.length;
        if (length > 3 * 1024 * 1024) { response.destroy(); reject(new Error("Respuesta de WordPress demasiado grande.")); }
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        try {
          resolve(parseWordPressResponse(response.statusCode, response.headers["retry-after"], Buffer.concat(chunks).toString("utf8")));
        } catch (error) { reject(error); }
      });
    });
    request.setTimeout(25_000, () => request.destroy(new Error("WordPress no respondió a tiempo. Comprueba el resultado antes de reintentar un cambio.")));
    request.on("error", reject);
    request.end(body);
  });
}
