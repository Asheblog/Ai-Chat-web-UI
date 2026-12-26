import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { get } from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";

const nonPublic = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) nonPublic.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) nonPublic.addSubnet(network, prefix, "ipv6");
const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");

function isPublicAddress(address: string, family: number): boolean {
  if (family === 4) return !nonPublic.check(address, "ipv4");
  return globalIPv6.check(address, "ipv6") && !nonPublic.check(address, "ipv6");
}

const rasterImageType = /^image\/(avif|bmp|gif|jpeg|png|apng|webp|x-icon|vnd\.microsoft\.icon)$/i;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

/** Public search hits never use the authenticated or loopback-capable profile transport. */
export async function fetchSearchImage(rawUrl: string, method = "GET", signal?: AbortSignal): Promise<Response> {
  if (method !== "GET" && method !== "HEAD") return new Response(null, { status: 405 });
  const timeout = AbortSignal.timeout(15_000);
  const requestSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    return new Response(null, { status: 400 });
  }

  for (let redirects = 0; redirects <= 5; redirects += 1) {
    if (target.protocol !== "https:" || target.username || target.password || target.port) {
      return new Response(null, { status: 403 });
    }
    const hostname = target.hostname.replace(/^\[|\]$/g, "");
    const family = isIP(hostname);
    try {
      const addresses = family ? [{ address: hostname, family }] : await lookup(hostname, { all: true });
      const pinned = addresses.find((entry) => isPublicAddress(entry.address, entry.family));
      if (!pinned) return new Response(null, { status: 403 });

      const upstream = await new Promise<IncomingMessage>((resolve, reject) => {
        const request = get(target, {
          agent: false,
          family: pinned.family,
          // Connect to the address just validated, while retaining the URL's hostname for TLS.
          lookup: (_hostname, _options, done) => done(null, pinned.address, pinned.family),
          method,
          headers: { Accept: "image/*" },
          signal: requestSignal,
        }, resolve);
        request.once("error", reject);
      });
      const status = upstream.statusCode ?? 502;
      if (redirectStatuses.has(status) && upstream.headers.location) {
        upstream.destroy();
        target = new URL(upstream.headers.location, target);
        continue;
      }
      const contentType = upstream.headers["content-type"]?.split(";", 1)[0].trim() ?? "";
      if (status !== 200 || !rasterImageType.test(contentType)) {
        upstream.destroy();
        return new Response(null, { status: status === 200 ? 415 : status >= 400 && status <= 599 ? status : 502 });
      }
      return new Response(method === "HEAD" ? null : Readable.toWeb(upstream) as ReadableStream, {
        status,
        headers: {
          "Content-Type": contentType,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch {
      return new Response(null, { status: 502 });
    }
  }
  return new Response(null, { status: 508 });
}
