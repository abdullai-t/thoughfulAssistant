import { resampleToInt16 } from '../shared/pcm';

interface CaptureRequest {
  microphone: boolean;
  systemAudio: boolean;
}

interface AudioApi {
  platform: string;
  onWindowsAudioStart?: (callback: (request: CaptureRequest) => void) => () => void;
  onWindowsAudioStop?: (callback: () => void) => () => void;
  windowsAudioChunk?: (chunk: { source: 'mic' | 'system'; sampleRate: number; pcm: Uint8Array }) => void;
  windowsAudioReady?: (result: { ok: boolean; message?: string }) => void;
}

const streams: MediaStream[] = [];
const contexts: AudioContext[] = [];

function tap(stream: MediaStream, source: 'mic' | 'system', api: AudioApi): void {
  const track = stream.getAudioTracks()[0];
  if (!track) throw new Error(source === 'mic'
    ? 'Windows did not provide a microphone track.'
    : 'Windows did not provide a system-audio track.');
  const context = new AudioContext();
  contexts.push(context);
  const input = context.createMediaStreamSource(stream);
  const processor = context.createScriptProcessor(4096, track.getSettings().channelCount || 1, 1);
  const silent = context.createGain();
  silent.gain.value = 0;
  processor.onaudioprocess = (event) => {
    const channel = event.inputBuffer.getChannelData(0);
    const pcm = resampleToInt16(channel, context.sampleRate, 24000);
    api.windowsAudioChunk?.({
      source,
      sampleRate: 24000,
      pcm: new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)
    });
  };
  input.connect(processor);
  processor.connect(silent);
  silent.connect(context.destination);
}

async function startSource(source: 'mic' | 'system', api: AudioApi): Promise<void> {
  const stream = source === 'mic'
    ? await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      video: false
    })
    : await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  streams.push(stream);
  tap(stream, source, api);
}

export function stopWindowsAudio(): void {
  for (const stream of streams) stream.getTracks().forEach(track => track.stop());
  streams.length = 0;
  for (const context of contexts) void context.close();
  contexts.length = 0;
}

export async function startWindowsAudio(request: CaptureRequest, api: AudioApi): Promise<void> {
  stopWindowsAudio();
  const jobs: Promise<void>[] = [];
  if (request.microphone) jobs.push(startSource('mic', api));
  if (request.systemAudio) jobs.push(startSource('system', api));
  if (!jobs.length) throw new Error('Enable Microphone or System audio in Settings.');
  const results = await Promise.allSettled(jobs);
  if (results.every(result => result.status === 'rejected')) {
    stopWindowsAudio();
    const reason = results
      .map(result => result.status === 'rejected' ? (result.reason instanceof Error ? result.reason.message : String(result.reason)) : '')
      .filter(Boolean)
      .join(' ');
    throw new Error(reason || 'Windows could not open the microphone or system audio. Screen answers still work without recording.');
  }
}

export function installWindowsAudio(api: AudioApi): () => void {
  if (api.platform !== 'win32' || !api.onWindowsAudioStart || !api.onWindowsAudioStop) return () => {};
  const stopStart = api.onWindowsAudioStart(request => {
    void startWindowsAudio(request, api).then(
      () => api.windowsAudioReady?.({ ok: true }),
      error => api.windowsAudioReady?.({
        ok: false,
        message: error instanceof Error ? error.message : 'Windows audio capture failed. Screen answers still work without recording.'
      })
    );
  });
  const stopStop = api.onWindowsAudioStop(() => stopWindowsAudio());
  return () => {
    stopStart();
    stopStop();
    stopWindowsAudio();
  };
}
