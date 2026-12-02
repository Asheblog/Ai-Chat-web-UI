import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNativeActions } from "./native-actions";

const electron = vi.hoisted(() => ({
  createFromBuffer: vi.fn(),
  write: vi.fn(),
  showSaveDialog: vi.fn(),
  ClipboardItem: class {},
}));

vi.mock("electron", () => ({
  clipboard: { write: electron.write },
  ClipboardItem: electron.ClipboardItem,
  dialog: { showSaveDialog: electron.showSaveDialog },
  nativeImage: { createFromBuffer: electron.createFromBuffer },
  Notification: class {},
  shell: {},
}));

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "aichat-native-actions-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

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

describe("saveRemoteFile", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("streams chunks to disk atomically and rejects oversized streams without OOM", async () => {
    const dir = await makeTempDir();
    const outPath = join(dir, "report.txt");
    electron.showSaveDialog.mockResolvedValue({ canceled: false, filePath: outPath });

    const streamOk = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("hello "));
        controller.enqueue(new TextEncoder().encode("world"));
        controller.close();
      },
    });
    const fetchMediaOk = vi.fn().mockResolvedValue({
      ok: true,
      response: new Response(streamOk, { status: 200 }),
    });
    const actionsOk = createNativeActions({
      getWindow: () => null,
      apiProxy: { fetchMedia: fetchMediaOk },
      maxRemoteSaveBytes: 64,
    });

    await expect(
      actionsOk.saveRemoteFile({ ...target, suggestedName: "report.txt" }),
    ).resolves.toEqual({ ok: true, filePath: outPath });
    await expect(readFile(outPath, "utf8")).resolves.toBe("hello world");
    expect(await readdir(dir)).toEqual(["report.txt"]);

    // Reject upfront by Content-Length before opening save dialog
    const cancelHeaderBody = vi.fn();
    const oversizedHeaderBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(10));
      },
      cancel: cancelHeaderBody,
    });
    const actionsHeaderLimit = createNativeActions({
      getWindow: () => null,
      apiProxy: {
        fetchMedia: vi.fn().mockResolvedValue({
          ok: true,
          response: new Response(oversizedHeaderBody, {
            status: 200,
            headers: { "Content-Length": "1024" },
          }),
        }),
      },
      maxRemoteSaveBytes: 64,
    });
    electron.showSaveDialog.mockClear();
    await expect(
      actionsHeaderLimit.saveRemoteFile({ ...target, suggestedName: "huge.bin" }),
    ).resolves.toMatchObject({ ok: false });
    expect(electron.showSaveDialog).not.toHaveBeenCalled();
    expect(cancelHeaderBody).toHaveBeenCalledOnce();

    // Reject mid-stream when Content-Length is absent and clean up temp files
    const blockedOutPath = join(dir, "stream-too-big.bin");
    electron.showSaveDialog.mockResolvedValue({ canceled: false, filePath: blockedOutPath });
    const cancelMidStream = vi.fn();
    const block = new Uint8Array(40);
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(block);
      },
      cancel: cancelMidStream,
    });
    const actionsStreamLimit = createNativeActions({
      getWindow: () => null,
      apiProxy: {
        fetchMedia: vi.fn().mockResolvedValue({
          ok: true,
          response: new Response(oversizedStream, { status: 200 }),
        }),
      },
      maxRemoteSaveBytes: 64,
    });

    await expect(
      actionsStreamLimit.saveRemoteFile({ ...target, suggestedName: "stream-too-big.bin" }),
    ).resolves.toMatchObject({ ok: false });
    expect(cancelMidStream).toHaveBeenCalled();
    expect(await readdir(dir)).toEqual(["report.txt"]);
  });
});
