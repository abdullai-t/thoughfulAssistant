import { EventEmitter } from 'events';
import { ipcMain, type BrowserWindow } from 'electron';
import type { AudioChunk, CaptureBackend, CaptureOptions } from './capture-backend';

export interface WindowsAudioChunk {
  source: 'mic' | 'system';
  sampleRate: number;
  pcm: Uint8Array | number[];
}

/**
 * Windows audio when native_addon.node is absent.
 * The renderer opens the microphone with getUserMedia and system audio with
 * getDisplayMedia. The main process installs a display-media handler that
 * selects the screen and loopback audio without a picker.
 */
export class WindowsMediaCapture extends EventEmitter implements CaptureBackend {
  private capturing = false;
  private systemCallback: ((chunk: AudioChunk) => void) | null = null;
  private micCallback: ((chunk: AudioChunk) => void) | null = null;
  private pending: { resolve: (ok: boolean) => void; reject: (error: Error) => void } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly getWindow: () => BrowserWindow | null) {
    super();
  }

  attach(): void {
    ipcMain.on('windows-audio:chunk', (_event, payload: WindowsAudioChunk) => this.receiveChunk(payload));
    ipcMain.on('windows-audio:ready', (_event, payload?: { ok?: boolean; message?: string }) => {
      this.markStarted(!!payload?.ok, payload?.message);
    });
  }

  startCapture(
    system: (chunk: AudioChunk) => void,
    mic: (chunk: AudioChunk) => void,
    options: CaptureOptions = { captureMicrophone: true, captureSystemAudio: true }
  ): Promise<boolean> {
    const win = this.getWindow();
    if (!win || win.isDestroyed()) {
      return Promise.reject(new Error('Windows audio capture needs the overlay window. Screen answers still work without recording.'));
    }
    this.systemCallback = system;
    this.micCallback = mic;
    this.capturing = true;
    win.webContents.send('windows-audio:start', {
      microphone: options.captureMicrophone !== false,
      systemAudio: options.captureSystemAudio !== false
    });
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.timer = setTimeout(() => {
        if (!this.pending) return;
        this.pending = null;
        this.capturing = false;
        reject(new Error('Windows did not start the microphone or system audio. Allow the microphone permission if Windows asks. Screen answers still work without recording.'));
      }, 20000);
    });
  }

  markStarted(ok: boolean, message?: string): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const pending = this.pending;
    this.pending = null;
    if (!pending) return;
    if (ok) {
      this.capturing = true;
      pending.resolve(true);
      return;
    }
    this.capturing = false;
    pending.reject(new Error(message || 'Windows audio capture failed. Screen answers still work without recording.'));
  }

  receiveChunk(chunk: WindowsAudioChunk): void {
    if (!this.capturing || !chunk?.pcm) return;
    const samples = Buffer.from(chunk.pcm);
    const audio: AudioChunk = {
      samples,
      sampleRate: chunk.sampleRate || 24000,
      channels: 1,
      isLoopback: chunk.source === 'system'
    };
    if (chunk.source === 'system') this.systemCallback?.(audio);
    else this.micCallback?.(audio);
    let sum = 0;
    const view = new Int16Array(samples.buffer, samples.byteOffset, Math.floor(samples.byteLength / 2));
    for (let i = 0; i < view.length; i++) sum += view[i] * view[i];
    const level = view.length ? Math.min(1, Math.sqrt(sum / view.length) / 32768) : 0;
    this.emit('level', { source: chunk.source, level });
  }

  stopCapture(): void {
    this.capturing = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.getWindow()?.webContents.send('windows-audio:stop');
    if (this.pending) {
      const pending = this.pending;
      this.pending = null;
      pending.resolve(false);
    }
  }

  isCapturing(): boolean {
    return this.capturing;
  }
}
