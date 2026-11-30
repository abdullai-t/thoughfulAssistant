import { BrowserWindow, screen } from 'electron';
import path from 'path';
import { EventEmitter } from 'events';
import type { WindowState } from '../shared/controls';

let nativeAddon: any;
try {
  nativeAddon = require('../../build/Release/native_addon.node');
} catch {
  try {
    nativeAddon = require(path.join(process.resourcesPath, 'native', 'native_addon.node'));
  } catch {
    console.warn('Native addon unavailable — using Electron window privacy controls');
    nativeAddon = null;
  }
}

export class WindowManager extends EventEmitter {
  private mainWindow: BrowserWindow | null = null;
  private protectionRequested = true;
  private protectionState: WindowState['contentProtection'] = 'unavailable';
  private isFullPassthrough = false;
  private visibilityRevision = 0;
  private interactOverride = false;
  private dragging = false;
  private dragOrigin: { cursorX: number; cursorY: number; winX: number; winY: number } | null = null;
  private dragTimer: ReturnType<typeof setInterval> | null = null;

  createOverlayWindow(config: {
    width: number;
    height: number;
    x: number;
    y: number;
    opacity: number;
    captureProtection?: boolean;
    clickThrough?: boolean;
  }): BrowserWindow {
    const display = screen.getPrimaryDisplay();
    const { width: screenW, height: screenH } = display.workAreaSize;

    this.mainWindow = new BrowserWindow({
      width: Math.min(config.width, screenW),
      height: Math.min(config.height, screenH),
      x: config.x,
      y: config.y,
      transparent: true,
      frame: false,
      alwaysOnTop: true,
      // Windows: toolbar + skipTaskbar is the tool-window style (no taskbar, no Alt+Tab).
      // macOS keeps the default window type; the Dock is hidden separately.
      ...(process.platform === 'win32' ? { type: 'toolbar' as const } : {}),
      skipTaskbar: true,
      resizable: true,
      hasShadow: false,
      opacity: config.opacity,
      focusable: false,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '../preload/preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false
      }
    });

    // Set always on top with highest level
    this.mainWindow.setAlwaysOnTop(true, 'screen-saver');
    this.mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

    // Request platform capture protection before the first visible frame.
    this.setContentProtection(config.captureProtection ?? true);

    // Subclass window so clicks on overlay never steal focus from other apps
    this.subclassForNoActivate();

    // Start in smart hit-test mode: preload toggles setIgnoreMouseEvents
    // dynamically based on whether mouse is over a UI element or transparent area
    if (!this.protectionRequested) this.setFullPassthrough(config.clickThrough ?? false);
    this.setPosition(config.x, config.y);
    this.mainWindow.on('show', () => {
      this.keepOffTaskbar();
      this.emitState();
    });
    this.mainWindow.on('hide', () => {
      this.setFocusableForInput(false);
      this.emitState();
    });
    this.mainWindow.on('focus', () => this.keepOffTaskbar());
    this.mainWindow.once('ready-to-show', () => this.stealthShow());

    // Windows puts the taskbar button back after restore. Re-apply stealth.
    this.mainWindow.on('restore', () => {
      this.reapplyDisplayAffinity();
      this.keepOffTaskbar();
    });

    this.mainWindow.on('closed', () => {
      this.endDrag();
      this.mainWindow = null;
    });

    return this.mainWindow;
  }

  applyStealthMode(): void {
    this.setContentProtection(true);
  }

  setContentProtection(enabled: boolean): void {
    this.protectionRequested = enabled;
    if (!this.mainWindow) return;
    try {
      this.mainWindow.setContentProtection(enabled);
      if (process.platform === 'win32' && nativeAddon) {
        const hwnd = this.mainWindow.getNativeWindowHandle();
        if (enabled) nativeAddon.applyStealthMode(hwnd);
        else nativeAddon.removeStealthMode(hwnd);
      }
      if (process.platform === 'win32') this.mainWindow.setSkipTaskbar?.(enabled);
      this.syncStealthPointer(enabled);
      // Electron 33 has the setter but no getter. Successful submission still
      // only means "requested", never verified exclusion by a capture app.
      const getter = (this.mainWindow as BrowserWindow & { isContentProtected?: () => boolean }).isContentProtected;
      const supported = getter ? getter.call(this.mainWindow) : ['darwin', 'win32'].includes(process.platform);
      this.protectionState = !enabled ? 'off' : supported ? 'requested' : 'unavailable';
    } catch (error) {
      this.protectionState = 'unavailable';
      console.warn('[window] Content protection unavailable:', error);
    }
    this.emitState();
  }

  private subclassForNoActivate(): void {
    if (!this.mainWindow || !nativeAddon) return;

    const hwnd = this.mainWindow.getNativeWindowHandle();
    const ok = nativeAddon.subclassForNoActivate(hwnd);
    console.log(`[window] Subclass for no-activate: ${ok ? 'OK' : 'FAILED'}`);
  }

  removeStealthMode(): void {
    this.setContentProtection(false);
  }

  reapplyDisplayAffinity(): void {
    this.setContentProtection(this.protectionRequested);
  }

  /**
   * Toggle full-passthrough mode.
   * When enabled: ALL clicks pass through (even over UI elements).
   * When disabled: smart hit-test in preload controls per-pixel click-through.
   */
  setFullPassthrough(enable: boolean): void {
    if (!this.mainWindow) return;

    if (nativeAddon) {
      const hwnd = this.mainWindow.getNativeWindowHandle();
      nativeAddon.setClickThrough(hwnd, enable);
    }

    this.mainWindow.setIgnoreMouseEvents(enable, { forward: true });
    if (enable) this.setFocusableForInput(false);

    this.isFullPassthrough = enable;
    this.mainWindow.webContents.send('window:hit-test-reset');
    this.emitState();
    console.log(`[window] Full passthrough: ${enable}`);
  }

  /**
   * Called by preload's smart hit-test (via IPC) to dynamically toggle
   * click-through based on whether the mouse is over a UI element.
   */
  handleSmartHitTest(ignore: boolean, options?: { forward: boolean }): void {
    if (!this.mainWindow || this.isFullPassthrough || this.dragging) return;

    if (ignore) {
      this.mainWindow.setIgnoreMouseEvents(true, options || { forward: true });
    } else {
      this.mainWindow.setIgnoreMouseEvents(false);
    }
  }

  /** Temporarily enable focus for typing (settings modal). Call with false when done. */
  setFocusableForInput(enable: boolean): void {
    if (!this.mainWindow) return;
    this.mainWindow.setFocusable(enable);
    if (enable) {
      if (!this.mainWindow.isVisible()) this.stealthShow();
      if (this.isFullPassthrough) this.setFullPassthrough(false);
      this.mainWindow.focus();
    } else if (this.mainWindow.isFocused()) this.mainWindow.blur();
    // Focusing a window makes Windows add a taskbar button again.
    this.keepOffTaskbar();
    console.log(`[window] Focusable for input: ${enable}`);
  }

  /**
   * Windows recreates the taskbar button on show, restore, and focus.
   * Settings lives in this same window, so one re-apply covers it.
   * macOS Dock visibility stays on app.dock.hide and is not touched here.
   */
  private keepOffTaskbar(): void {
    if (process.platform !== 'win32' || !this.protectionRequested) return;
    const wins = typeof BrowserWindow.getAllWindows === 'function'
      ? BrowserWindow.getAllWindows()
      : (this.mainWindow ? [this.mainWindow] : []);
    const apply = () => {
      for (const win of wins) {
        if (!win || win.isDestroyed()) continue;
        win.setSkipTaskbar?.(true);
        if (!nativeAddon?.applyToolWindowStyle) continue;
        try { nativeAddon.applyToolWindowStyle(win.getNativeWindowHandle()); } catch { /* addon is optional */ }
      }
    };
    apply();
    setTimeout(apply, 0);
    setTimeout(apply, 50);
  }

  /**
   * Reapply the requested capture flag before showing without stealing focus.
   * This is not a guarantee that third-party capture software excludes it.
   */
  stealthShow(): void {
    if (!this.mainWindow) return;
    this.visibilityRevision++;

    this.reapplyDisplayAffinity();
    this.keepOffTaskbar();
    // hide(), not minimize(): minimize puts a window on the taskbar.
    this.mainWindow.showInactive();
    this.keepOffTaskbar();
  }

  toggleVisibility(): void {
    if (!this.mainWindow) return;

    if (this.mainWindow.isVisible()) {
      this.hide();
    } else {
      this.stealthShow();
    }
  }

  hide(): void {
    this.visibilityRevision++;
    this.mainWindow?.hide();
  }

  async withoutOverlay<T>(take: () => Promise<T>): Promise<T> {
    // Hiding the window makes Windows cancel desktopCapturer. Move it off-screen instead.
    if (process.platform === 'win32') return this.withoutOverlayOffScreen(take);
    const win = this.mainWindow;
    const visible = win?.isVisible();
    const revision = this.visibilityRevision;
    // Hide only for our own screenshot, not as a third-party capture bypass.
    if (visible) win?.hide();
    try {
      if (visible) await new Promise(resolve => setTimeout(resolve, 180));
      return await take();
    } finally {
      // A user Hide/Quit during capture wins over automatic restoration.
      if (visible && win && !win.isDestroyed() && revision === this.visibilityRevision) this.stealthShow();
    }
  }

  private async withoutOverlayOffScreen<T>(take: () => Promise<T>): Promise<T> {
    const win = this.mainWindow;
    if (!win || win.isDestroyed() || !win.isVisible()) return take();
    const [x, y] = win.getPosition();
    const revision = this.visibilityRevision;
    win.setPosition(x, y + 10000);
    try {
      await new Promise(resolve => setTimeout(resolve, 180));
      return await take();
    } finally {
      if (!win.isDestroyed() && revision === this.visibilityRevision) win.setPosition(x, y);
    }
  }

  toggleInteractMode(): void {
    const nextPassthrough = !this.isFullPassthrough;
    if (this.protectionRequested) this.interactOverride = !nextPassthrough;
    this.setFullPassthrough(nextPassthrough);
  }

  /** Capture protection hides the window from recording, so the pointer must not give it away. */
  private syncStealthPointer(enabled: boolean): void {
    if (!enabled) {
      if (this.interactOverride || this.isFullPassthrough) {
        this.interactOverride = false;
        this.setFullPassthrough(false);
      }
      return;
    }
    if (!this.interactOverride) this.setFullPassthrough(true);
  }

  isFullPassthroughEnabled(): boolean {
    return this.isFullPassthrough;
  }

  setOpacity(opacity: number): void {
    this.mainWindow?.setOpacity(Math.max(0.1, Math.min(1, opacity)));
  }

  setPosition(x: number, y: number): void {
    if (!this.mainWindow) return;
    const bounds = this.mainWindow.getBounds();
    const area = screen.getDisplayMatching({ ...bounds, x, y }).workArea;
    // Keep the drag handle and recovery buttons reachable on the target display.
    this.mainWindow.setPosition(
      Math.round(Math.max(area.x, Math.min(x, area.x + area.width - bounds.width))),
      Math.round(Math.max(area.y, Math.min(y, area.y + area.height - Math.min(bounds.height, area.height))))
    );
  }

  /**
   * Pointer drag for a transparent frameless window. CSS -webkit-app-region
   * does not move that kind of window on Windows, so the main process tracks
   * the screen cursor until the renderer releases the pointer.
   */
  beginDrag(): void {
    if (!this.mainWindow || this.isFullPassthrough || !this.mainWindow.isVisible()) return;
    const cursor = screen.getCursorScreenPoint();
    const [winX, winY] = this.mainWindow.getPosition();
    this.dragOrigin = { cursorX: cursor.x, cursorY: cursor.y, winX, winY };
    this.dragging = true;
    this.mainWindow.setIgnoreMouseEvents(false);
    if (!this.dragTimer) this.dragTimer = setInterval(() => this.dragMove(), 16);
  }

  dragMove(): void {
    if (!this.dragging || !this.dragOrigin || !this.mainWindow) return;
    const cursor = screen.getCursorScreenPoint();
    this.setPosition(
      this.dragOrigin.winX + (cursor.x - this.dragOrigin.cursorX),
      this.dragOrigin.winY + (cursor.y - this.dragOrigin.cursorY)
    );
  }

  endDrag(): void {
    this.dragging = false;
    this.dragOrigin = null;
    if (this.dragTimer) {
      clearInterval(this.dragTimer);
      this.dragTimer = null;
    }
  }

  moveBy(dx: number, dy: number): void {
    if (!this.mainWindow) return;
    const [x, y] = this.mainWindow.getPosition();
    this.setPosition(x + dx, y + dy);
  }

  setSize(width: number, height: number): void {
    this.mainWindow?.setSize(width, height);
  }

  getWindow(): BrowserWindow | null {
    return this.mainWindow;
  }

  isStealthEnabled(): boolean {
    return this.protectionState === 'requested';
  }

  getState(): WindowState {
    return {
      visible: this.mainWindow?.isVisible() ?? false,
      passthrough: this.isFullPassthrough,
      contentProtection: this.protectionState,
      protectionNote: process.platform === 'darwin'
        ? 'Best effort only: macOS ScreenCaptureKit apps can still capture this overlay. Test your sharing setup. The app remains visible in Activity Monitor.'
        : 'Capture exclusion is requested from the OS, not verified for your recording software. Test before sharing.'
    };
  }

  private emitState(): void {
    const state = this.getState();
    this.emit('state', state);
    if (this.mainWindow && !this.mainWindow.webContents.isDestroyed()) {
      this.mainWindow.webContents.send('window:state', state);
    }
  }

  getNativeAddon(): any {
    return nativeAddon;
  }
}
