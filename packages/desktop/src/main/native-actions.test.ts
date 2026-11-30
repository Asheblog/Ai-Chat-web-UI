import { beforeEach, describe, expect, it, vi } from "vitest";
import { createNativeActions } from "./native-actions";

const electron = vi.hoisted(() => ({
  createFromBuffer: vi.fn(),
  write: vi.fn(),
  ClipboardItem: class {},
}));

vi.mock("electron", () => ({
  clipboard: { write: electron.write },
  ClipboardItem: electron.ClipboardItem,
  dialog: {},
  nativeImage: { createFromBuffer: electron.createFromBuffer },
  Notification: class {},
  shell: {},
}));

const target = {
  profileId: "saved-profile",
  endpoint: "https://chat.example.com",
  url: "/uploads/example.png",
};

function setup(response: Response) {
  const fetchMedia = vi.fn().mockResolvedValue({ ok: true, response });
  const actions = createNativeActions({ getWindow: () => null, apiProxy: { fetchMedia } });
  return { actions, fetchMedia };
}

describe("copyRemoteImage", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    electron.createFromBuffer.mockReturnValue({ isEmpty: () => false, toPNG: () => Buffer.from([1]) });
  });

  it("copies image bytes fetched through the media proxy", async () => {
    const { actions, fetchMedia } = setup(new Response(Uint8Array.of(1, 2), {
      headers: { "Content-Type": "image/png" },
    }));

    await expect(actions.copyRemoteImage(target)).resolves.toBe(true);
    expect(fetchMedia).toHaveBeenCalledWith({
      profileId: target.profileId, endpoint: target.endpoint, rawUrl: target.url,
      signal: expect.any(AbortSignal),
    });
    expect(electron.createFromBuffer).toHaveBeenCalledWith(Buffer.from([1, 2]));
    expect(electron.write).toHaveBeenCalledOnce();
  });

  it("does not copy a failed response or non-image body", async () => {
    for (const response of [
      new Response("not found", { status: 404, headers: { "Content-Type": "image/png" } }),
      new Response("not an image", { headers: { "Content-Type": "text/plain" } }),
    ]) {
      await expect(setup(response).actions.copyRemoteImage(target)).resolves.toBe(false);
    }
    expect(electron.createFromBuffer).not.toHaveBeenCalled();
    expect(electron.write).not.toHaveBeenCalled();
  });

  it("stops consuming oversized images even without Content-Length", async () => {
    const cancel = vi.fn();
    const block = new Uint8Array(1024 * 1024);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(block); },
      cancel,
    });
    const { actions } = setup(new Response(body, { headers: { "Content-Type": "image/png" } }));

    await expect(actions.copyRemoteImage(target)).resolves.toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
    expect(electron.createFromBuffer).not.toHaveBeenCalled();
    expect(electron.write).not.toHaveBeenCalled();
  });
});
