import { desktopCapturer, screen, session } from 'electron';
import { pickScreenSource } from '../services/ocr/screen-capture';

/** Auto-select the screen and Windows loopback device. No system picker. */
export function installWindowsDisplayMedia(): void {
  if (process.platform !== 'win32') return;
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: 2, height: 2 }
      });
      const primaryId = String(screen.getPrimaryDisplay().id);
      const source = pickScreenSource(sources, primaryId);
      if (!source) {
        callback({});
        return;
      }
      callback({ video: source, audio: 'loopback' });
    } catch (error) {
      console.warn('[windows-media] Could not choose a display:', error);
      callback({});
    }
  }, { useSystemPicker: false });
}
