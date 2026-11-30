/** Convert mic or loopback samples to the 24 kHz mono PCM the transcription pipeline expects. */
export function resampleToInt16(input: Float32Array, fromRate: number, toRate = 24000): Int16Array {
  const sourceRate = fromRate > 0 ? fromRate : toRate;
  const ratio = sourceRate / toRate;
  const length = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(length);
  for (let i = 0; i < length; i++) {
    const pos = i * ratio;
    const index = Math.floor(pos);
    const next = Math.min(index + 1, input.length - 1);
    const frac = pos - index;
    const sample = (input[index] ?? 0) + ((input[next] ?? 0) - (input[index] ?? 0)) * frac;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
  }
  return out;
}
