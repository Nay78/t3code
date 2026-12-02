import {
  SPEECH_MAX_OPTIONS_BYTES,
  type SpeechCustomWords,
  type SpeechBenchmarkTier,
  SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import recommendationPolicy from "./speechRecommendationPolicy.json" with { type: "json" };

const decodeOptions = Schema.decodeUnknownSync(Schema.fromJsonString(SpeechTranscriptionOptions));
const encodeOptions = Schema.encodeSync(Schema.fromJsonString(SpeechTranscriptionOptions));

export type SpeechRecommendationRole = "recommended" | "faster" | "accurate";
type RecommendationModel = {
  readonly id: string;
  readonly languages: readonly string[];
  readonly benchmark?: {
    readonly accuracy: Readonly<Record<string, { readonly errorPercent: number }>>;
    readonly secondsPer30s: {
      readonly cpu?: number | null;
      readonly accelerated: number | null;
    };
  };
};

/** Reference accuracy/speed picks; no preference or incomplete measurements get no badge. */
export function recommendSpeechModels(
  models: readonly RecommendationModel[],
  languages: readonly string[],
  tier: SpeechBenchmarkTier | undefined,
) {
  const wanted = [...new Set(languages)];
  const roles = new Map<string, SpeechRecommendationRole>();
  if (wanted.length === 0 || tier === undefined) return roles;
  const policy = recommendationPolicy;
  const scored = models.flatMap((model) => {
    if (!wanted.every((language) => model.languages.includes(language))) return [];
    const errors = wanted.map((language) => model.benchmark?.accuracy[language]?.errorPercent);
    const wait = model.benchmark?.secondsPer30s[tier];
    if (
      wait == null ||
      !Number.isFinite(wait) ||
      wait < 0 ||
      errors.some((error) => error === undefined || !Number.isFinite(error) || error < 0)
    )
      return [];
    const measured = errors as number[];
    const error = Math.exp(
      measured.reduce((sum, value) => sum + Math.log(value), 0) / measured.length,
    );
    return [
      {
        id: model.id,
        error,
        worst: Math.max(...measured),
        wait,
        cost: error + policy.waitWeight * Math.max(0, wait - policy.freeWaitSeconds),
      },
    ];
  });
  if (scored.length === 0) return roles;
  const useful = scored.filter((model) => model.worst < policy.maxLanguageErrorPercent);
  const pool = useful.length ? useful : scored;
  const lowest = (items: typeof scored, score: (item: (typeof scored)[number]) => number) =>
    items.reduce<(typeof scored)[number] | undefined>(
      (best, item) => (best === undefined || score(item) < score(best) ? item : best),
      undefined,
    );
  const withinBudget = pool.filter((model) => model.wait <= policy.overallMaxWaitSeconds);
  const best = (
    useful.length
      ? lowest(withinBudget.length ? withinBudget : pool, (model) => model.cost)
      : lowest(pool, (model) => model.worst + model.error / 1000)
  )!;
  const quicker = pool.filter((model) => model.wait < best.wait);
  const fast = useful.length
    ? (lowest(
        quicker.filter((model) => model.wait <= policy.fastMaxWaitSeconds),
        (model) => model.error,
      ) ?? lowest(quicker, (model) => model.wait + model.error / 1000))
    : undefined;
  const accurate = useful.length
    ? lowest(
        pool.filter(
          (model) => model.error < best.error && model.wait <= policy.accurateMaxWaitSeconds,
        ),
        (model) => model.error,
      )
    : undefined;
  for (const [model, role] of [
    [best, "recommended"],
    [fast, "faster"],
    [accurate, "accurate"],
  ] as const) {
    if (model && !roles.has(model.id)) roles.set(model.id, role);
  }
  return roles;
}

// Only offer explicit hints understood by all cloud APIs; other languages can still be detected.
export const cloudSpeechLanguages = {
  supportsLanguageDetection: true,
  languages:
    "ar bg ca cs da de el en es fa fi fr hi hr hu id it ja ko mk ms nl pl pt ro ru sk sv th tr uk ur vi zh".split(
      " ",
    ),
};

/** Resolve the language the model can produce from the requested language. */
export function effectiveSpeechLanguage(
  model: { readonly languages: readonly string[]; readonly supportsLanguageDetection: boolean },
  intent: string,
): string {
  if (model.languages.length === 1) return model.languages[0]!;
  if (intent !== "auto" && model.languages.includes(intent)) return intent;
  if (model.supportsLanguageDetection) return "auto";
  return model.languages.find((language) => language === "en") ?? model.languages[0] ?? "auto";
}

/** The final byte count can arrive before the download finishes writing to disk. */
export function speechModelDownloadPercent(downloaded: number, size: number) {
  return Math.min(99, Math.floor((downloaded * 100) / size));
}

/**
 * The model first-run setup offers: the selected one, else the benchmark pick, else any that the
 * server would really transcribe the person's language with. Without a language hint,
 * offer only the selected model, without a recommendation.
 */
export function chooseSetupSpeechModel<
  Model extends RecommendationModel & {
    readonly supportsLanguageDetection: boolean;
  },
>(
  models: readonly Model[],
  input: {
    readonly selectedModelId: string;
    readonly intent: string;
    readonly preferred: readonly string[];
    readonly benchmarkTier: SpeechBenchmarkTier | undefined;
  },
) {
  if (input.intent === "auto" && input.preferred.length === 0) {
    const model = models.find(({ id }) => id === input.selectedModelId);
    return model && { model, language: null, recommended: false };
  }
  for (const language of input.intent === "auto" ? input.preferred : [input.intent]) {
    const capable = models.filter((model) => {
      const effective = effectiveSpeechLanguage(model, input.intent);
      return effective === language || (effective === "auto" && model.languages.includes(language));
    });
    const recommendedId = recommendSpeechModels(capable, [language], input.benchmarkTier)
      .keys()
      .next().value;
    const model =
      capable.find(({ id }) => id === input.selectedModelId) ??
      capable.find(({ id }) => id === recommendedId) ??
      capable[0];
    if (model) return { model, language, recommended: model.id === recommendedId };
  }
  return undefined;
}

const vocabularyKey = (value: string) => value.trim().normalize("NFC").toLocaleLowerCase();

/**
 * Project spellings win over personal ones. Hint terms, such as the project name or the
 * correction cue, only steer recognition, so they travel apart from the dictionary.
 */
export function resolveSpeechVocabulary(input: {
  readonly personal: SpeechCustomWords;
  readonly project: SpeechCustomWords;
  readonly hints?: ReadonlyArray<string>;
}): { readonly speechCustomWords: SpeechCustomWords; readonly speechHints: string[] } {
  const seen = new Set<string>();
  const speechCustomWords = [...input.project, ...input.personal]
    .flatMap(({ term, aliases }) => {
      if (seen.has(vocabularyKey(term))) return [];
      seen.add(vocabularyKey(term));
      const uniqueAliases = aliases.filter((alias) => {
        if (seen.has(vocabularyKey(alias))) return false;
        seen.add(vocabularyKey(alias));
        return true;
      });
      return [{ term, aliases: uniqueAliases }];
    })
    .slice(0, 100);
  const known = new Set(
    speechCustomWords.flatMap(({ term, aliases }) => [term, ...aliases].map(vocabularyKey)),
  );
  // A hint that is already a dictionary entry keeps that entry and its aliases in place.
  const speechHints = (input.hints ?? []).flatMap((hint) => {
    const term = hint.replace(/\s+/g, " ").trim();
    if (term.length === 0 || term.length > 50 || known.has(vocabularyKey(term))) return [];
    known.add(vocabularyKey(term));
    return [term];
  });
  return { speechCustomWords, speechHints };
}

/** Binary requests contain a four-byte JSON length, UTF-8 options, then unencoded PCM. */
export function encodeSpeechPcmRequest(
  pcm: Uint8Array,
  options: SpeechTranscriptionOptions,
): Uint8Array<ArrayBuffer> {
  const metadata = new TextEncoder().encode(encodeOptions(options));
  if (metadata.byteLength > SPEECH_MAX_OPTIONS_BYTES)
    throw new Error("Speech options are too large.");
  const body = new Uint8Array(4 + metadata.byteLength + pcm.byteLength);
  new DataView(body.buffer).setUint32(0, metadata.byteLength, true);
  body.set(metadata, 4);
  body.set(pcm, 4 + metadata.byteLength);
  return body;
}

export function decodeSpeechPcmRequest(body: Uint8Array) {
  if (body.byteLength < 4) throw new Error("Missing speech options.");
  const length = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, true);
  if (length > SPEECH_MAX_OPTIONS_BYTES || 4 + length >= body.byteLength)
    throw new Error("Invalid speech options length.");
  const options = decodeOptions(
    new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(4, 4 + length)),
  );
  return { pcm: body.subarray(4 + length), options };
}

/** Encodes 16 kHz mono PCM samples as a 16-bit WAV file, clamping samples outside [-1, 1]. */
export function encodeSpeechWav(samples: Float32Array): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const tag = (at: number, value: string) =>
    new Uint8Array(buffer, at, 4).set(new TextEncoder().encode(value));
  tag(0, "RIFF");
  view.setUint32(4, buffer.byteLength - 8, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, buffer.byteLength - 44, true);
  for (let index = 0; index < samples.length; index++) {
    const sample = Math.max(-1, Math.min(1, samples[index]!));
    view.setInt16(44 + index * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
  }
  return buffer;
}

const PAUSE_WINDOW_SAMPLES = 1_600;
const LONG_PAUSE_SAMPLES = 8 * PAUSE_WINDOW_SAMPLES;
const PAUSE_PAD_SAMPLES = 2 * PAUSE_WINDOW_SAMPLES;
const EDGE_PAD_SAMPLES = 3 * PAUSE_WINDOW_SAMPLES;
const SOUND_RMS_SQUARED = (150 / 32_768) ** 2;

const WSOLA_WINDOW = 640;
const WSOLA_HOP = WSOLA_WINDOW / 2;
const WSOLA_TOLERANCE = 80;
const WSOLA_HANN = Float32Array.from(
  { length: WSOLA_WINDOW },
  (_, index) => 0.5 * (1 - Math.cos((2 * Math.PI * index) / WSOLA_WINDOW)),
);

/** Shorten long silences in 16 kHz mono PCM while keeping margins around speech. */
export function shortenSpeechPauses(samples: Float32Array): Float32Array {
  let keptFrom = 0;
  let lastSoundEnd = 0;
  const kept: Array<readonly [number, number]> = [];
  let keptLength = 0;

  for (let offset = 0; offset < samples.length; offset += PAUSE_WINDOW_SAMPLES) {
    const end = Math.min(offset + PAUSE_WINDOW_SAMPLES, samples.length);
    let energy = 0;
    for (let index = offset; index < end; index++) {
      const value = samples[index]!;
      energy += value * value;
    }
    if (energy < (end - offset) * SOUND_RMS_SQUARED) continue;

    if (lastSoundEnd === 0) {
      keptFrom = Math.max(0, offset - EDGE_PAD_SAMPLES);
    } else if (offset - lastSoundEnd >= LONG_PAUSE_SAMPLES) {
      const keptUntil = lastSoundEnd + PAUSE_PAD_SAMPLES;
      kept.push([keptFrom, keptUntil]);
      keptLength += keptUntil - keptFrom;
      keptFrom = offset - PAUSE_PAD_SAMPLES;
    }
    lastSoundEnd = end;
  }

  if (lastSoundEnd === 0) return samples;
  const keptUntil = Math.min(samples.length, lastSoundEnd + EDGE_PAD_SAMPLES);
  if (kept.length === 0) {
    return keptFrom === 0 && keptUntil === samples.length
      ? samples
      : samples.slice(keptFrom, keptUntil);
  }
  kept.push([keptFrom, keptUntil]);
  keptLength += keptUntil - keptFrom;

  const output = new Float32Array(keptLength);
  let writeAt = 0;
  for (const [start, end] of kept) {
    output.set(samples.subarray(start, end), writeAt);
    writeAt += end - start;
  }
  return output;
}

/** Speed up 16 kHz mono PCM via 50%-overlap WSOLA so voice pitch stays unchanged. */
export function accelerateSpeech(samples: Float32Array, speed: number): Float32Array {
  if (!Number.isFinite(speed) || speed <= 1 || samples.length < WSOLA_WINDOW) return samples;

  const maxOutput = Math.ceil(samples.length / speed) + WSOLA_WINDOW * 2;
  const output = new Float32Array(maxOutput);

  for (let i = 0; i < WSOLA_HOP; i++) output[i] = samples[i]!;
  for (let i = WSOLA_HOP; i < WSOLA_WINDOW; i++) output[i] = samples[i]! * WSOLA_HANN[i]!;

  let prevRead = 0;
  let frame = 1;
  for (;;) {
    const targetRead = Math.round(frame * WSOLA_HOP * speed);
    if (targetRead + WSOLA_WINDOW > samples.length) break;

    const refStart = prevRead + WSOLA_HOP;
    const minCand = Math.max(0, targetRead - WSOLA_TOLERANCE);
    const maxCand = Math.min(samples.length - WSOLA_WINDOW, targetRead + WSOLA_TOLERANCE);
    let bestCand = targetRead;
    let bestScore = Number.NEGATIVE_INFINITY;

    if (refStart + WSOLA_HOP <= samples.length) {
      for (let cand = minCand; cand <= maxCand; cand++) {
        let dot = 0;
        let energy = 0;
        for (let i = 0; i < WSOLA_HOP; i += 2) {
          const sample = samples[cand + i]!;
          dot += sample * samples[refStart + i]!;
          energy += sample * sample;
        }
        const score = dot / (Math.sqrt(energy) + 1e-9);
        if (score > bestScore) {
          bestScore = score;
          bestCand = cand;
        }
      }
    }

    const outStart = frame * WSOLA_HOP;
    for (let i = 0; i < WSOLA_WINDOW; i++) {
      output[outStart + i] = output[outStart + i]! + samples[bestCand + i]! * WSOLA_HANN[i]!;
    }
    prevRead = bestCand;
    frame += 1;
  }

  const tailRead = prevRead + WSOLA_HOP;
  const tailOut = frame * WSOLA_HOP;
  const tailLength = Math.max(0, samples.length - tailRead);
  const fadeIn = Math.min(WSOLA_HOP, tailLength);
  for (let i = 0; i < fadeIn; i++) {
    output[tailOut + i] = output[tailOut + i]! + samples[tailRead + i]! * WSOLA_HANN[i]!;
  }
  for (let i = fadeIn; i < tailLength; i++) {
    output[tailOut + i] = samples[tailRead + i]!;
  }
  return output.subarray(0, Math.max(tailOut + tailLength, frame * WSOLA_HOP));
}

export function processVoiceNotePcm(
  samples: Float32Array,
  options?: { readonly trimPauses?: boolean; readonly speed?: number },
): Float32Array {
  const trimPauses = options?.trimPauses ?? true;
  const speed = options?.speed ?? 1.25;
  let processed = trimPauses ? shortenSpeechPauses(samples) : samples;
  if (speed > 1) processed = accelerateSpeech(processed, speed);
  return processed.length > 0 ? processed : samples;
}

export function pcmInt16BytesToFloat32(bytes: Uint8Array): Float32Array {
  const int16 =
    bytes.byteOffset % 2 === 0
      ? new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2))
      : new Int16Array(Uint8Array.from(bytes).buffer, 0, Math.floor(bytes.byteLength / 2));
  const pcm = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) pcm[i] = int16[i]! / 32_768;
  return pcm;
}

export function voiceNoteFileName(
  now: { readonly toISOString: () => string },
  extension = "wav",
): string {
  const stamp = now.toISOString().slice(0, 19).replaceAll(":", "-");
  return `voice-note-${stamp}.${extension}`;
}
