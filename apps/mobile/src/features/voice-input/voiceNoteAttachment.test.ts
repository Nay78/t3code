import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("./voiceDestination", () => ({ decodeVoiceRecording: null }));
vi.mock("../../lib/composerImages", () => ({
  createComposerBytesAttachment: vi.fn(),
  createComposerFileAttachment: vi.fn(),
}));

import { createMobileVoiceNoteAttachment } from "./voiceNoteAttachment";

function int16BytesFromTone(seconds: number): Uint8Array {
  const count = Math.round(seconds * 16_000);
  const samples = new Int16Array(count);
  for (let i = 0; i < count; i++) {
    samples[i] = Math.round(0.5 * 32_767 * Math.sin((2 * Math.PI * 440 * i) / 16_000));
  }
  return new Uint8Array(samples.buffer);
}

describe("createMobileVoiceNoteAttachment", () => {
  it("decodes, trims pauses, speeds up, and writes a WAV attachment", async () => {
    const silence = new Uint8Array(16_000 * 2);
    const speech = int16BytesFromTone(1.0);
    const raw = new Uint8Array(silence.length + speech.length + silence.length);
    raw.set(speech, silence.length);

    const writeBytes = vi.fn(async (input) => ({
      id: "att-1",
      type: "file" as const,
      name: input.name,
      mimeType: input.mimeType,
      sizeBytes: input.bytes.byteLength,
      fileUri: "file:///docs/t3-composer-attachments/voice.wav",
    }));

    const attachment = await createMobileVoiceNoteAttachment({
      uri: "file:///tmp/raw.m4a",
      maxBytes: 10 * 1024 * 1024,
      trimPauses: true,
      speed: 1.25,
      now: () => new Date("2026-12-02T12:34:56.000Z"),
      decode: async () => raw,
      writeBytes,
    });

    expect(writeBytes).toHaveBeenCalledOnce();
    const written = writeBytes.mock.calls[0]![0];
    expect(written.name).toBe("voice-note-2026-12-02T12-34-56.wav");
    expect(written.mimeType).toBe("audio/wav");
    const header = new TextDecoder().decode(written.bytes.subarray(0, 12));
    expect([header.slice(0, 4), header.slice(8, 12)]).toEqual(["RIFF", "WAVE"]);
    // 3.0s raw -> ~1.6s after edge trim -> ~1.28s at 1.25x (< 1.5s = 48,000 bytes + 44 header)
    expect(written.bytes.byteLength).toBeLessThan(48_044);
    expect(attachment.mimeType).toBe("audio/wav");
  });

  it("falls back to attaching the raw M4A file when the native decoder is unavailable", async () => {
    const copyFile = vi.fn(async (input) => ({
      id: "att-2",
      type: "file" as const,
      name: input.name,
      mimeType: input.mimeType,
      sizeBytes: 12_345,
      fileUri: "file:///docs/t3-composer-attachments/voice.m4a",
    }));

    const attachment = await createMobileVoiceNoteAttachment({
      uri: "file:///tmp/raw.m4a",
      maxBytes: 10 * 1024 * 1024,
      trimPauses: true,
      speed: 1.25,
      now: () => new Date("2026-12-02T12:34:56.000Z"),
      decode: null,
      copyFile,
    });

    expect(copyFile).toHaveBeenCalledWith({
      uri: "file:///tmp/raw.m4a",
      name: "voice-note-2026-12-02T12-34-56.m4a",
      mimeType: "audio/mp4",
      sizeBytes: null,
      maxBytes: 10 * 1024 * 1024,
    });
    expect(attachment.mimeType).toBe("audio/mp4");
  });
});
