import { desktopCapturer, screen } from 'electron';
import { ensureScreenPermission, getScreenPermissionStatus, ScreenPermissionError } from './screen-permission';
import { visionJpeg, visionPixelSize } from '../ai/vision-image';

export interface CapturedScreen {
  imageDataUrl: string;
  ocrDataUrl: string;
  width: number;
  height: number;
  timestamp: number;
  displayId: string;
}

export function pickScreenSource<T extends { display_id?: string; thumbnail?: { isEmpty?: () => boolean } }>(
  sources: T[],
  displayId?: string
): T | undefined {
  const usable = sources.filter(source => !source.thumbnail?.isEmpty?.());
  const pool = usable.length ? usable : sources;
  if (displayId) {
    const match = pool.find(source => source.display_id && source.display_id === displayId);
    if (match) return match;
  }
  return pool[0];
}

export function listDisplays() {
  return screen.getAllDisplays().map((display, index) => ({
    id: String(display.id),
    label: display.label || 'Display ' + (index + 1) + ' (' + display.size.width + ' × ' + display.size.height + ')'
  }));
}

export async function captureScreen(displayId = 'cursor', options: { allowPermissionPrompt?: boolean } = {}): Promise<CapturedScreen> {
  const display = displayId === 'cursor'
    ? screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    : screen.getAllDisplays().find(item => String(item.id) === displayId);
  if (!display) throw new Error('The selected display is disconnected. Choose a display in Settings.');
  await ensureScreenPermission(options.allowPermissionPrompt ?? true);
  const thumbnailSize = visionPixelSize(
    display.size.width * display.scaleFactor,
    display.size.height * display.scaleFactor
  );
  let sources;
  try {
    sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize
    });
  } catch (error) {
    const status = getScreenPermissionStatus();
    if (status === 'needs-approval' || status === 'restricted') throw new ScreenPermissionError(status === 'restricted');
    const message = error instanceof Error ? error.message : String(error);
    if (process.platform === 'win32') {
      throw new Error(`Windows could not capture the display (${message}). Allow screen capture and try again. Audio is not required.`);
    }
    throw error;
  }
  // Fail closed if permission was revoked while capture was in flight.
  await ensureScreenPermission(false);
  const source = pickScreenSource(sources, String(display.id));
  if (!source || source.thumbnail.isEmpty()) {
    throw new Error(process.platform === 'win32'
      ? 'Windows did not return a display image. Screen answers need a display capture; audio is not required.'
      : 'No screen image is available. Check Screen & System Audio Recording permission and restart the app.');
  }
  const thumbnail = source.thumbnail;
  const size = thumbnail.getSize();
  const ocrLongEdge = Math.max(size.width, size.height);
  const ocrImage = ocrLongEdge > 1600
    ? thumbnail.resize(visionPixelSize(size.width, size.height, 1600))
    : thumbnail;
  return {
    imageDataUrl: 'data:image/jpeg;base64,' + visionJpeg(thumbnail).toString('base64'),
    ocrDataUrl: 'data:image/png;base64,' + ocrImage.toPNG().toString('base64'),
    width: size.width, height: size.height, timestamp: Date.now(), displayId: String(display.id)
  };
}
