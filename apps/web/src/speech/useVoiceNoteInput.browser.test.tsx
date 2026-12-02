import { useEffect } from "react";
import { expect, it, vi } from "vite-plus/test";
import { render, stubGlobal } from "../../test/render";
import { useVoiceNoteInput } from "./useVoiceNoteInput";

vi.mock("./browserMicrophones", () => ({ chooseRecordingMicrophone: async () => "" }));

type VoiceNote = ReturnType<typeof useVoiceNoteInput>;

function Probe(props: {
  ownerKey: string;
  trimPauses?: boolean;
  speed?: number;
  attach: (file: File) => Promise<boolean>;
  onChange: (voiceNote: VoiceNote) => void;
}) {
  const voiceNote = useVoiceNoteInput({
    ownerKey: props.ownerKey,
    disabled: false,
    fileStagingLimit: 50 * 1024 * 1024,
    ...(props.trimPauses === undefined ? {} : { trimPauses: props.trimPauses }),
    ...(props.speed === undefined ? {} : { speed: props.speed }),
    attach: props.attach,
    readDraftText: () => "draft",
  });
  useEffect(() => {
    props.onChange(voiceNote);
  });
  return null;
}

function capture() {
  let receive:
    | ((event: { data: Float32Array<ArrayBuffer> | number | "stopped" }) => void)
    | undefined;
  const stopTrack = vi.fn();
  const resources = new DisposableStack();
  resources.use(
    stubGlobal(
      "AudioContext",
      class {
        audioWorklet = { addModule: async () => {} };
        createMediaStreamSource() {
          return { connect() {} };
        }
        resume = async () => {};
        close = async () => {};
      },
    ),
  );
  resources.use(
    stubGlobal(
      "AudioWorkletNode",
      class {
        port = {
          set onmessage(handler: typeof receive) {
            receive = handler;
          },
          postMessage(message: string) {
            if (message === "stop") receive?.({ data: "stopped" });
          },
          close() {},
        };
        connect() {}
        disconnect() {}
      },
    ),
  );
  resources.use(
    vi.spyOn(navigator.mediaDevices, "getUserMedia").mockResolvedValue({
      getTracks: () => [{ stop: stopTrack, addEventListener() {} }],
    } as unknown as MediaStream),
  );
  return {
    feed: (data: Float32Array<ArrayBuffer> | number) => receive?.({ data }),
    stopTrack,
    [Symbol.dispose]: () => resources.dispose(),
  };
}

function tone(seconds: number): Float32Array<ArrayBuffer> {
  const out = new Float32Array(Math.round(seconds * 16_000));
  for (let i = 0; i < out.length; i++) {
    out[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / 16_000);
  }
  return out;
}

it("attaches the recording as a processed WAV file instead of transcribing it", async () => {
  using microphone = capture();
  const attach = vi.fn(async (_file: File) => true);
  let voiceNote!: VoiceNote;
  await using _screen = await render(
    <Probe ownerKey="thread-a" attach={attach} onChange={(next) => (voiceNote = next)} />,
  );
  expect(voiceNote.available).toBe(true);

  await voiceNote.start();
  await vi.waitFor(() => expect(voiceNote.state.phase).toBe("recording"));
  microphone.feed(0.4);
  microphone.feed(new Float32Array(16_000));
  microphone.feed(tone(1.0));
  microphone.feed(new Float32Array(16_000));
  await vi.waitFor(() => expect(voiceNote.level).toBeGreaterThan(0));
  const submit = vi.fn();
  voiceNote.submitAfterDictation(submit);

  await vi.waitFor(() => expect(submit).toHaveBeenCalledExactlyOnceWith("draft"));
  expect(attach).toHaveBeenCalledOnce();
  const file = attach.mock.calls[0]![0];
  expect(file.type).toBe("audio/wav");
  expect(file.name).toMatch(/^voice-note-.*\.wav$/);
  const header = new TextDecoder().decode(new Uint8Array(await file.arrayBuffer(), 0, 12));
  expect([header.slice(0, 4), header.slice(8, 12)]).toEqual(["RIFF", "WAVE"]);
  // 3.0s raw -> ~1.6s after edge trim -> ~1.28s at 1.25x (< 1.5s = 48,044 bytes)
  expect(file.size).toBeGreaterThan(44);
  expect(file.size).toBeLessThan(48_044);
  expect(voiceNote.state.phase).toBe("idle");
});

it("discards the recording when it is cancelled or its draft changes", async () => {
  using _microphone = capture();
  const attach = vi.fn(async (_file: File) => true);
  let voiceNote!: VoiceNote;
  await using screen = await render(
    <Probe ownerKey="thread-a" attach={attach} onChange={(next) => (voiceNote = next)} />,
  );

  await voiceNote.start();
  await vi.waitFor(() => expect(voiceNote.state.phase).toBe("recording"));
  voiceNote.cancel();
  await vi.waitFor(() => expect(voiceNote.state.phase).toBe("idle"));

  await voiceNote.start();
  await vi.waitFor(() => expect(voiceNote.state.phase).toBe("recording"));
  await screen.rerender(
    <Probe ownerKey="thread-b" attach={attach} onChange={(next) => (voiceNote = next)} />,
  );
  await vi.waitFor(() => expect(voiceNote.state.phase).toBe("idle"));
  expect(attach).not.toHaveBeenCalled();
});
