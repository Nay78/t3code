import { expect, it } from "vite-plus/test";
import { voiceNoteFileName, voiceNoteLimitSeconds } from "./useVoiceNoteInput";

it("caps a voice note at the capture limit or what the attachment limit fits", () => {
  expect(voiceNoteLimitSeconds(50 * 1024 * 1024)).toBe(300);
  expect(voiceNoteLimitSeconds(null)).toBe(300);
  expect(voiceNoteLimitSeconds(44 + 32_000 * 60)).toBe(60);
  expect(voiceNoteLimitSeconds(10)).toBe(1);
});

it("names a voice note by when it was recorded", () => {
  expect(voiceNoteFileName(new Date("2026-11-24T09:05:07.123Z"))).toBe(
    "voice-note-2026-11-24T09-05-07.wav",
  );
});
