const assert = require('node:assert/strict');
const vm = require('node:vm');
const path = require('node:path');
const { buildSync } = require('esbuild');

function load(file, mocks = {}) {
  const code = buildSync({
    entryPoints: [path.resolve(__dirname, '..', file)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    external: Object.keys(mocks),
    write: false
  }).outputFiles[0].text;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, Buffer, setTimeout, clearTimeout,
    process: { platform: 'win32', env: {} },
    console: { log() {}, warn() {}, error() {} },
    require: name => Object.hasOwn(mocks, name) ? mocks[name] : require(name)
  });
  return module.exports;
}

const { resampleToInt16 } = load('src/shared/pcm.ts');
const tone = new Float32Array([0, 1, 0, -1, 0.5, -0.5, 0.25, -0.25]);
const same = resampleToInt16(tone, 24000, 24000);
assert.equal(same.length, 8);
assert.equal(same[1], 32767);
assert.equal(same[3], -32768);
const down = resampleToInt16(tone, 48000, 24000);
assert.equal(down.length, 4);
assert.ok(down[0] <= 32767 && down[0] >= -32768);
console.log('PASS: Windows PCM is 24 kHz signed 16-bit');

const handlers = {};
const { WindowsMediaCapture } = load('src/services/audio/windows-media-capture.ts', {
  electron: { ipcMain: { on: (name, fn) => { handlers[name] = fn; } } }
});
const sent = [];
const window = { isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } };
const capture = new WindowsMediaCapture(() => window);
capture.attach();
const system = [];
const mic = [];
(async () => {
  const started = capture.startCapture(chunk => system.push(chunk), chunk => mic.push(chunk), {
    captureMicrophone: true, captureSystemAudio: true
  });
  assert.equal(sent[0][0], 'windows-audio:start');
  assert.equal(sent[0][1].microphone, true);
  assert.equal(sent[0][1].systemAudio, true);
  handlers['windows-audio:ready'](null, { ok: true });
  assert.equal(await started, true);
  handlers['windows-audio:chunk'](null, { source: 'system', sampleRate: 24000, pcm: Uint8Array.from([0, 0, 1, 0]) });
  handlers['windows-audio:chunk'](null, { source: 'mic', sampleRate: 24000, pcm: Uint8Array.from([2, 0]) });
  assert.equal(system[0].isLoopback, true);
  assert.equal(system[0].samples.length, 4);
  assert.equal(mic[0].isLoopback, false);
  const failed = capture.startCapture(() => {}, () => {});
  handlers['windows-audio:ready'](null, { ok: false, message: 'Windows could not open the microphone. Screen answers still work without recording.' });
  await assert.rejects(failed, /Screen answers still work/);
  capture.stopCapture();
  assert.equal(capture.isCapturing(), false);
  assert.equal(sent.at(-1)[0], 'windows-audio:stop');
  console.log('PASS: Windows audio fallback reports a clear failure and does not require the native addon');
})().catch(error => { console.error(error); process.exitCode = 1; });

const { pickScreenSource } = load('src/services/ocr/screen-capture.ts', {
  electron: { desktopCapturer: {}, screen: {}, systemPreferences: { getMediaAccessStatus: () => 'granted' } }
});
const blankId = { display_id: '', thumbnail: { isEmpty: () => false } };
const emptyImage = { display_id: '7', thumbnail: { isEmpty: () => true } };
const matched = { display_id: '7', thumbnail: { isEmpty: () => false } };
assert.equal(pickScreenSource([blankId, emptyImage], '7'), blankId);
assert.equal(pickScreenSource([emptyImage, matched], '7'), matched);
assert.equal(pickScreenSource([matched], 'missing'), matched);
console.log('PASS: Windows display capture uses the screen directly when the display id is blank');
