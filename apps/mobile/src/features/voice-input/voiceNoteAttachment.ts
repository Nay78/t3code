import { VOICE_RECORDING_LIMIT_SECONDS } from "@t3tools/client-runtime/voice-input";
import {
  encodeSpeechWav,
  pcmInt16BytesToFloat32,
  processVoiceNotePcm,
  voiceNoteFileName,
} from "@t3tools/shared/speech";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";
import {
  createComposerBytesAttachment,
  createComposerFileAttachment,
  type DraftComposerFileAttachment,
} from "../../lib/composerImages";
import { decodeVoiceRecording } from "./voiceDestination";

const PCM_BYTES_PER_SECOND = 16_000 * 2;
const MAX_PCM_BYTES = PCM_BYTES_PER_SECOND * VOICE_RECORDING_LIMIT_SECONDS;

export async function createMobileVoiceNoteAttachment(input: {
  readonly uri: string;
  readonly maxBytes: number;
  readonly trimPauses: boolean;
  readonly speed: number;
  readonly signal?: AbortSignal;
  readonly now?: () => Date;
  readonly decode?: ((uri: string) => Promise<Uint8Array>) | null;
  readonly writeBytes?: typeof createComposerBytesAttachment;
  readonly copyFile?: typeof createComposerFileAttachment;
}): Promise<DraftComposerFileAttachment> {
  const decode = input.decode === undefined ? decodeVoiceRecording : input.decode;
  const now = input.now ?? (() => new Date());
  const writeBytes = input.writeBytes ?? createComposerBytesAttachment;
  const copyFile = input.copyFile ?? createComposerFileAttachment;

  if (decode === null) {
    return copyFile({
      uri: input.uri,
      name: voiceNoteFileName(now(), "m4a"),
      mimeType: "audio/mp4",
      sizeBytes: null,
      maxBytes: input.maxBytes,
    });
  }

  const decoded = await decode(input.uri);
  if (input.signal?.aborted) {
    throw new Error(m(msg("Voice note was cancelled.")));
  }
  if (!decoded.length || decoded.length % 2 !== 0) {
    throw new Error(m(msg("This recording couldn’t be read. Try recording again.")));
  }
  const pcm = pcmInt16BytesToFloat32(decoded.subarray(0, MAX_PCM_BYTES));
  const processed = processVoiceNotePcm(pcm, {
    trimPauses: input.trimPauses,
    speed: input.speed,
  });
  const wav = encodeSpeechWav(processed);
  return writeBytes({
    bytes: new Uint8Array(wav),
    name: voiceNoteFileName(now(), "wav"),
    mimeType: "audio/wav",
    maxBytes: input.maxBytes,
  });
}
