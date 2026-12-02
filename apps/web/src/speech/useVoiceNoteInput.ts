import {
  voiceInputBlocksSubmission,
  type VoiceInputErrorCode,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import { encodeSpeechWav, processVoiceNotePcm, voiceNoteFileName } from "@t3tools/shared/speech";
import { msg } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { m } from "../i18n/messages";
import { chooseRecordingMicrophone } from "./browserMicrophones";
import { createBrowserPcmCapture } from "./browserPcmCapture";

const IDLE: VoiceInputState = { phase: "idle", error: null, errorAction: null };
/** The capture worklet stops at five minutes of 16 kHz audio. */
const CAPTURE_LIMIT_SECONDS = 300;
const WAV_BYTES_PER_SECOND = 32_000;
const WAV_HEADER_BYTES = 44;

/** The longest recording whose WAV still fits the environment's attachment limit. */
export function voiceNoteLimitSeconds(fileStagingLimit: number | null): number {
  if (fileStagingLimit === null) return CAPTURE_LIMIT_SECONDS;
  const fits = Math.floor((fileStagingLimit - WAV_HEADER_BYTES) / WAV_BYTES_PER_SECOND);
  return Math.max(1, Math.min(CAPTURE_LIMIT_SECONDS, fits));
}

export { voiceNoteFileName };

type VoiceNoteInput = {
  /** The draft the recording belongs to. Changing it discards a recording in progress. */
  readonly ownerKey: string;
  readonly disabled: boolean;
  readonly fileStagingLimit: number | null;
  readonly trimPauses?: boolean;
  readonly speed?: number;
  /** Adds the finished recording to the draft. */
  readonly attach: (file: File) => Promise<boolean>;
  readonly readDraftText: () => string;
};

type Capture = ReturnType<typeof createBrowserPcmCapture>;

/**
 * Records the microphone and attaches the audio to the draft instead of transcribing it.
 * No transcription destination or consent is involved: the file is sent with the message
 * to the thread's own environment and model, like any other attachment.
 */
export function useVoiceNoteInput(input: VoiceNoteInput) {
  const [state, setState] = useState<VoiceInputState>(IDLE);
  const [level, setLevel] = useState(0);
  const [recordingStartedAt, setRecordingStartedAt] = useState<number | null>(null);
  const captureRef = useRef<{ capture: Capture; abort: AbortController } | null>(null);
  const finishingRef = useRef<Promise<boolean> | null>(null);
  const readInput = useStableCallback(() => input);

  const reset = () => {
    captureRef.current = null;
    setRecordingStartedAt(null);
    setLevel(0);
  };

  const fail = (message: string, code?: VoiceInputErrorCode) => {
    const active = captureRef.current;
    active?.abort.abort();
    active?.capture.cancelRecording();
    reset();
    setState({
      phase: "error",
      error: message,
      errorAction: null,
      ...(code ? { errorCode: code } : {}),
    });
  };

  const cancel = useStableCallback(() => {
    const active = captureRef.current;
    if (!active) {
      if (state.phase === "error") setState(IDLE);
      return;
    }
    active.abort.abort();
    active.capture.cancelRecording();
    reset();
    setState(IDLE);
  });

  const finish = useStableCallback((): Promise<boolean> => {
    if (finishingRef.current) return finishingRef.current;
    const active = captureRef.current;
    if (!active) return Promise.resolve(false);
    const ownerKey = readInput().ownerKey;
    const run = (async () => {
      try {
        await active.capture.recorder.stop();
        const uri = active.capture.recorder.uri;
        if (captureRef.current !== active) return false;
        reset();
        if (!uri) {
          setState({
            phase: "error",
            error: m(msg("No audio was recorded.")),
            errorAction: null,
            errorCode: "no-speech",
          });
          return false;
        }
        const pcm = new Float32Array(await (await fetch(uri)).arrayBuffer());
        active.capture.deleteRecording(uri);
        if (readInput().ownerKey !== ownerKey) {
          setState(IDLE);
          return false;
        }
        const latest = readInput();
        const processed = processVoiceNotePcm(pcm, {
          trimPauses: latest.trimPauses ?? true,
          speed: latest.speed ?? 1.25,
        });
        const file = new File([encodeSpeechWav(processed)], voiceNoteFileName(new Date()), {
          type: "audio/wav",
        });
        setState(IDLE);
        return await latest.attach(file);
      } catch (error) {
        fail(
          error instanceof Error ? error.message : m(msg("Voice note failed.")),
          "finish-failed",
        );
        return false;
      }
    })().then((attached) => {
      finishingRef.current = null;
      return attached;
    });
    finishingRef.current = run;
    return run;
  });

  const start = useStableCallback(async () => {
    if (readInput().disabled || captureRef.current) return;
    const abort = new AbortController();
    const capture = createBrowserPcmCapture(
      {
        getMicrophoneId: chooseRecordingMicrophone,
        onLevel: setLevel,
        onDurationLimit: () => void finish(),
        onError: (message, code) => {
          if (captureRef.current?.capture === capture) fail(message, code);
        },
      },
      // Nothing is transcribed, so capture keeps every chunk for the recording file.
      async () => ({ locale: "auto", transcribe: async () => "" }),
    );
    captureRef.current = { capture, abort };
    setState({ phase: "preparing", error: null, errorAction: null });
    try {
      await capture.transcriber.prepare({ signal: abort.signal });
      await capture.recorder.prepareToRecordAsync();
      if (captureRef.current?.capture !== capture) return;
      capture.recorder.record({
        forDuration: voiceNoteLimitSeconds(readInput().fileStagingLimit),
      });
      setRecordingStartedAt(Date.now());
      setState({ phase: "recording", error: null, errorAction: null });
    } catch (error) {
      if (abort.signal.aborted || captureRef.current?.capture !== capture) return;
      const blocked = error instanceof DOMException && error.name === "NotAllowedError";
      fail(
        blocked
          ? m(msg("Microphone access is blocked."))
          : error instanceof Error
            ? error.message
            : m(msg("Could not start the microphone.")),
        blocked ? "microphone-blocked" : "start-failed",
      );
    }
  });

  // A recording belongs to the draft it started in.
  const ownerRef = useRef(input.ownerKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the microphone capture when its draft changes or input is disabled
  useEffect(() => {
    if (ownerRef.current === input.ownerKey && !input.disabled) return;
    ownerRef.current = input.ownerKey;
    cancel();
  }, [input.ownerKey, input.disabled, cancel]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the microphone capture when the editor unmounts
  useEffect(
    () => () => {
      captureRef.current?.abort.abort();
      captureRef.current?.capture.cancelRecording();
    },
    [],
  );

  const submitAfterDictation = useStableCallback((submit: (text: string) => void) => {
    if (readInput().disabled || state.phase === "preparing") return;
    if (!voiceInputBlocksSubmission(state)) {
      submit(readInput().readDraftText());
      return;
    }
    void finish().then((attached) => {
      if (attached) submit(readInput().readDraftText());
    });
  });

  return {
    available:
      typeof navigator !== "undefined" &&
      Boolean(navigator.mediaDevices?.getUserMedia) &&
      typeof AudioWorkletNode !== "undefined" &&
      // Null means the environment accepts no file attachments.
      input.fileStagingLimit !== null,
    state,
    level,
    recordingStartedAt,
    recordingLimitSeconds: voiceNoteLimitSeconds(input.fileStagingLimit),
    preparing: state.phase === "preparing",
    blocksSubmission: voiceInputBlocksSubmission(state),
    start,
    stop: useStableCallback(async () => {
      await finish();
    }),
    cancel,
    submitAfterDictation,
  };
}
