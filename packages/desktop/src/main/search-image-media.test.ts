import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApiProxy } from "./api-proxy";

const { lookup, get } = vi.hoisted(() => ({ lookup: vi.fn(), get: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup }));
vi.mock("node:https", () => ({ get }));

function serve(statusCode: number, headers: Record<string, string>, body = "") {
  get.mockImplementationOnce((_url, _options, receive) => {
    receive(Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers }));
    return { once: vi.fn() };
  });
}

describe("search-image media protocol", () => {
  const getProfile = vi.fn();
  const generalFetch = vi.fn();
  const proxy = createApiProxy({
    getProfile,
    fetch: generalFetch,
    tokenStore: { getToken: vi.fn(), clearTokenIfCurrent: vi.fn(), setToken: vi.fn() },
  });
  const request = (url: string) => proxy.handleMediaProtocol({
    url: `aichat-media://search-image?profileId=test&url=${encodeURIComponent(url)}`,
  });

  beforeEach(() => {
    vi.resetAllMocks();
    lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    generalFetch.mockResolvedValue(new Response("not a search-image transport"));
  });

  it("passes an image stream through without a profile and pins the validated address", async () => {
    serve(200, { "content-type": "image/png" }, "test image bytes");
    const res = await request("https://images.example/thumbnail.png");
    expect(getProfile).not.toHaveBeenCalled();
    expect(generalFetch).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(await res.text()).toBe("test image bytes");
    const [url, options] = get.mock.calls[0];
    expect(url.hostname).toBe("images.example");
    expect(options.family).toBe(4);
    expect(options.headers).not.toHaveProperty("Authorization");
    const resolved = vi.fn();
    options.lookup(url.hostname, {}, resolved);
    expect(resolved).toHaveBeenCalledWith(null, "93.184.216.34", 4);
  });

  it("does not send a request to a private or non-HTTPS destination", async () => {
    lookup.mockResolvedValue([{ address: "10.0.0.3", family: 4 }]);
    expect((await request("https://images.example/private.png")).status).toBe(403);
    expect((await request("http://images.example/thumbnail.png")).status).toBe(403);
    expect(get).not.toHaveBeenCalled();
  });

  it("revalidates every redirect destination before connecting", async () => {
    lookup.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
    lookup.mockResolvedValueOnce([{ address: "10.0.0.3", family: 4 }]);
    serve(302, { location: "https://other.example/thumbnail.png" });
    expect((await request("https://images.example/thumbnail.png")).status).toBe(403);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("does not return a non-image success as a media response", async () => {
    serve(200, { "content-type": "text/html" }, "not an image");
    expect((await request("https://images.example/thumbnail.png")).status).toBe(415);
  });
});
