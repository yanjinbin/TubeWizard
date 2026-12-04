const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');

const source = readFileSync('src/content/inject.js', 'utf8');
const ranges = (...items) => ({ length: items.length, start: i => items[i][0], end: i => items[i][1] });

function setup({ live = false, time = 120 } = {}) {
  let now = 20000;
  let nextId = 1;
  const timers = new Map();
  const listeners = new Map();
  const elements = new Map();
  function element() {
    return {
      style: {}, children: [], isConnected: true,
      append(...children) { this.children.push(...children); },
      appendChild(child) { this.append(child); },
      insertBefore(child) { this.append(child); },
      remove() { this.isConnected = false; },
      addEventListener() {},
    };
  }
  const controls = element();
  const state = {
    video: { ...element(), currentTime: time, readyState: 2, paused: false,
      seeking: false, ended: false, duration: live ? Infinity : 600,
      buffered: ranges(), seekable: ranges([live ? 100 : 0, live ? 200 : 600]) },
    seeks: [], qualityChanges: [],
  };
  const player = {
    querySelector: () => state.video,
    classList: { contains: () => false },
    getAvailableQualityLevels: () => ['hd2160', 'hd1080', 'medium'],
    getVideoData: () => ({ video_id: 'one', isLive: live }),
    getPlayerResponse: () => ({ videoDetails: { isLive: live } }),
    setPlaybackQualityRange() {},
    setPlaybackQuality(q) { state.qualityChanges.push(q); },
    seekTo(t) { state.seeks.push(t); },
  };
  state.player = player;
  const document = {
    documentElement: element(),
    getElementById: id => id === 'movie_player' ? player : elements.get(id),
    querySelector: sel => sel.includes('video') ? state.video : sel === '.ytp-right-controls' ? controls : null,
    querySelectorAll: () => [state.video],
    createElement: element,
    addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) || []), fn]); },
  };
  const windowListeners = new Map();
  const window = {
    addEventListener: (type, fn) => windowListeners.set(type, fn),
    dispatchEvent() {},
  };
  const addTimer = (fn, ms, repeat) => { const id = nextId++; timers.set(id, { fn, at: now + ms, ms, repeat }); return id; };
  vm.runInNewContext(source, {
    window, document, performance: { now: () => now },
    HTMLVideoElement: class {}, DOMException, CustomEvent: class {},
    MutationObserver: class { observe() {} disconnect() {} },
    PerformanceObserver: class { observe() {} },
    setInterval: (fn, ms) => addTimer(fn, ms, true),
    setTimeout: (fn, ms) => addTimer(fn, ms, false),
    clearInterval: id => timers.delete(id), clearTimeout: id => timers.delete(id),
  });
  state.advance = async ms => {
    const until = now + ms;
    while (true) {
      const due = [...timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, t] = due;
      now = t.at;
      if (t.repeat) t.at += t.ms; else timers.delete(id);
      t.fn();
      await Promise.resolve();
    }
    now = until;
  };
  state.emit = (type, props = {}) => (listeners.get(type) || []).forEach(fn => fn({ target: state.video, ...props }));
  state.hud = (extra = {}) => {
    windowListeners.get('yte:settings')({ detail: { bufferHud: true, autoQuality: false, ...extra } });
    return controls.children.at(-1);
  };
  return state;
}

test('recovery captures position before a synchronous quality reset', async () => {
  const s = setup();
  s.player.setPlaybackQuality = () => { s.video.currentTime = 0; };
  await s.advance(9000);
  assert.equal(s.seeks[0], 120);
});

test('recovery follows a replaced media element after a delayed reset', async () => {
  const s = setup();
  await s.advance(10000);
  s.video.isConnected = false;
  s.video = { ...s.video, isConnected: true, currentTime: 0 };
  const count = s.seeks.length;
  await s.advance(2000);
  assert.ok(s.seeks.length > count);
  assert.equal(s.seeks.at(-1), 120);
});

test('navigation cancels pending recovery even when the player is reused', async () => {
  const s = setup();
  await s.advance(9000);
  s.video.currentTime = 0;
  s.emit('yt-navigate-start');
  const count = s.seeks.length;
  await s.advance(1000);
  assert.equal(s.seeks.length, count);
});

test('pause cancels pending recovery', async () => {
  const s = setup();
  await s.advance(9000);
  s.video.currentTime = 0;
  s.video.paused = true;
  const count = s.seeks.length;
  await s.advance(1000);
  assert.equal(s.seeks.length, count);
});

test('manual interaction cancels pending recovery', async () => {
  const s = setup();
  await s.advance(9000);
  s.video.currentTime = 10;
  s.emit('pointerdown');
  const count = s.seeks.length;
  await s.advance(1000);
  assert.equal(s.seeks.length, count);
});

test('live recovery clamps expired positions to the seekable window', async () => {
  const s = setup({ live: true, time: 80 });
  await s.advance(9000);
  assert.equal(s.seeks[0], 100);
});

test('live recovery waits when the seekable window is unavailable', async () => {
  const s = setup({ live: true });
  s.video.seekable = ranges();
  await s.advance(10000);
  assert.deepEqual(s.seeks, []);
});

test('live HUD shows distance from the available live edge', () => {
  const s = setup({ live: true, time: 180 });
  assert.match(s.hud().children.map(el => el.textContent).join(' '), /Live delay.*20\.0s/);
});

test('normal video HUD does not show live delay', () => {
  const s = setup();
  assert.doesNotMatch(s.hud().children.filter(el => !el.hidden).map(el => el.textContent).join(' '), /Live delay/);
});

test('recovery uses the last checkpoint when metadata resets before the watchdog', async () => {
  const s = setup();
  s.video.readyState = 4;
  await s.advance(1000);
  s.video.currentTime = 0;
  s.video.readyState = 0;
  await s.advance(9000);
  assert.equal(s.seeks[0], 120);
});

test('recovery does not undo forward playback progress', async () => {
  const s = setup();
  await s.advance(9000);
  s.video.currentTime = 130;
  const count = s.seeks.length;
  await s.advance(5000);
  assert.equal(s.seeks.length, count);
});

test('recovery expires after playback stays healthy for the grace period', async () => {
  const s = setup();
  await s.advance(19000);
  s.video.readyState = 4;
  s.video.currentTime = 125;
  await s.advance(11000);
  s.video.currentTime = 0;
  const count = s.seeks.length;
  await s.advance(2000);
  assert.equal(s.seeks.length, count);
});

test('a rewind by YouTube while stalled is undone even when playback resumes', async () => {
  const s = setup();
  s.video.readyState = 4;
  await s.advance(1000);
  s.video.readyState = 2;
  await s.advance(2000);
  // YouTube reloads the stream at an earlier position and plays on.
  s.video.currentTime = 110;
  s.video.readyState = 4;
  await s.advance(1000);
  assert.deepEqual(s.seeks, [120]);
});

test('a rewind by YouTube shortly after a stall clears is undone', async () => {
  const s = setup();
  s.video.readyState = 4;
  await s.advance(1000);
  s.video.readyState = 2;
  await s.advance(1000);
  s.video.readyState = 4;
  s.video.currentTime = 121;
  await s.advance(3000);
  s.video.currentTime = 100;
  await s.advance(1000);
  assert.deepEqual(s.seeks, [121]);
});

test('a hanging rewind seek by YouTube is overridden', async () => {
  const s = setup();
  s.video.readyState = 4;
  await s.advance(1000);
  s.video.readyState = 1;
  s.video.seeking = true;
  s.video.currentTime = 105;
  s.emit('seeking');
  await s.advance(1000);
  assert.deepEqual(s.seeks, [120]);
});

test('a slow user seek backward is not undone by the stall guard', async () => {
  const s = setup();
  s.video.readyState = 4;
  await s.advance(1000);
  s.emit('pointerdown');
  await s.advance(2500); // scrubbing the progress bar
  s.emit('pointerup');
  s.video.currentTime = 30;
  s.video.seeking = true;
  s.video.readyState = 1;
  s.emit('seeking');
  await s.advance(3000);
  s.video.seeking = false;
  await s.advance(12000);
  assert.ok(s.seeks.every(t => t <= 30), `unexpected seeks ${s.seeks}`);
});

test('a looping video wrapping to the start is not treated as a rewind', async () => {
  const s = setup({ time: 599 });
  s.video.loop = true;
  s.video.readyState = 4;
  await s.advance(1000);
  s.video.currentTime = 0;
  s.video.readyState = 2;
  await s.advance(1000);
  s.video.currentTime = 0.5;
  await s.advance(10000);
  assert.ok(s.seeks.every(t => t < 5), `unexpected seeks ${s.seeks}`);
});

test('changing the video identity cancels recovery without navigation events', async () => {
  const s = setup();
  await s.advance(9000);
  s.player.getVideoData = () => ({ video_id: 'two' });
  s.video.currentTime = 0;
  const count = s.seeks.length;
  await s.advance(1000);
  assert.equal(s.seeks.length, count);
});

test('live retries use the updated seekable window', async () => {
  const s = setup({ live: true });
  await s.advance(9000);
  s.video.currentTime = 0;
  s.video.seekable = ranges([140, 220]);
  await s.advance(1000);
  assert.equal(s.seeks.at(-1), 140);
});

test('live HUD reports unavailable timing instead of zero delay', () => {
  const s = setup({ live: true });
  s.video.seekable = ranges();
  assert.match(s.hud().children.at(-1).textContent, /Live delay.*--/);
});

test('an archived stream does not show live delay', () => {
  const s = setup();
  s.player.getVideoData = () => ({ video_id: 'one', isLive: false, isLiveContent: true });
  assert.equal(s.hud().children.at(-1).hidden, true);
});

test('buffer growth prevents a recovery on a slow connection', async () => {
  const s = setup();
  for (let i = 0; i < 30; i++) {
    s.video.buffered = ranges([120, 120 + i / 10]);
    await s.advance(1000);
  }
  assert.deepEqual(s.seeks, []);
});

test('the watchdog skips ads', async () => {
  const s = setup();
  s.player.classList.contains = name => name === 'ad-showing';
  await s.advance(30000);
  assert.deepEqual(s.seeks, []);
});

test('recovery survives a temporary gap between media elements', async () => {
  const s = setup();
  await s.advance(9000);
  const oldVideo = s.video;
  s.video = null;
  await s.advance(1000);
  s.video = { ...oldVideo, currentTime: 0 };
  await s.advance(1000);
  assert.equal(s.seeks.length, 2);
  assert.equal(s.seeks.at(-1), 120);
});

test('recovery uses checkpoint when readyState is 1 or 2 when currentTime resets to 0', async () => {
  const s = setup();
  s.video.readyState = 4;
  await s.advance(1000);
  s.video.currentTime = 0;
  s.video.readyState = 1;
  await s.advance(9000);
  assert.equal(s.seeks[0], 120);
});

test('seeking event without user gesture preserves checkpoint', async () => {
  const s = setup();
  s.video.readyState = 4;
  await s.advance(1000);
  s.video.currentTime = 0;
  s.video.readyState = 2;
  s.emit('seeking');
  await s.advance(9000);
  assert.equal(s.seeks[0], 120);
});

test('user manual seek backward updates checkpoint and cancels recovery', async () => {
  const s = setup();
  await s.advance(9000);
  assert.equal(s.seeks[0], 120);
  // User clicks on progress bar to seek to 30
  s.emit('pointerdown');
  s.video.currentTime = 30;
  s.emit('seeking');
  await s.advance(1000);
  // Watchdog should not force seek back to 120
  assert.equal(s.seeks.length, 1);
});

test('pausing preserves lastPosition so resume stall can still recover', async () => {
  const s = setup();
  await s.advance(1000); // checkpoint at 120
  s.video.paused = true;
  await s.advance(5000);
  // Resumes playback, but connection hangs and currentTime resets to 0
  s.video.paused = false;
  s.video.currentTime = 0;
  s.video.readyState = 1;
  await s.advance(9000);
  assert.equal(s.seeks.at(-1), 120);
});

test('transient pause event during media reload does not cancel recovery', async () => {
  const s = setup();
  await s.advance(9000);
  assert.equal(s.seeks[0], 120);
  // Browser emits pause event when video source reloads
  s.emit('pause');
  s.video.currentTime = 0;
  await s.advance(2000);
  // Recovery should still retry the target position because it was not user-paused
  assert.ok(s.seeks.length >= 2);
  assert.equal(s.seeks.at(-1), 120);
});


// ─── Speed colour vs the bitrate the preferred quality needs ─────────────────
function speedEl(s, kbps, settings) {
  s.player.getStatsForNerds = () => ({ bandwidth_kbps: String(kbps) });
  return s.hud(settings).children[1];
}

test('speed below the preferred quality bitrate is red', () => {
  const s = setup();
  const el = speedEl(s, 8000, { preferredQuality: 'hd2160', preferredFps: 60 });
  assert.equal(el.textContent, '8.0 Mbps');
  assert.equal(el.style.color, '#ff6b6b');
  assert.match(el.title, /30 Mbps.*2160p60/);
});

test('speed well above the preferred quality bitrate is green', () => {
  const s = setup();
  const el = speedEl(s, 70000, { preferredQuality: 'hd2160', preferredFps: 60 });
  assert.equal(el.style.color, '#7CFC9B');
});

test('speed just above the requirement is yellow', () => {
  const s = setup();
  const el = speedEl(s, 22000, { preferredQuality: 'hd2160', preferredFps: 30 });
  assert.equal(el.style.color, '#FFD93D');
  assert.match(el.title, /20 Mbps.*2160p30/);
});

test('speed requirement is capped by the best quality the video offers', () => {
  const s = setup();
  s.player.getAvailableQualityLevels = () => ['hd1080', 'hd720', 'medium', 'auto'];
  const el = speedEl(s, 12000, { preferredQuality: 'hd2160', preferredFps: 30 });
  assert.match(el.title, /5 Mbps.*1080p30/);
  assert.equal(el.style.color, '#7CFC9B');
});

test('60 fps does not raise the requirement below 720p', () => {
  const s = setup();
  s.player.getAvailableQualityLevels = () => ['large', 'medium'];
  const el = speedEl(s, 1000, { preferredQuality: 'large', preferredFps: 60 });
  assert.match(el.title, /1\.1 Mbps.*480p$/);
});

test('unknown speed stays neutral', () => {
  const s = setup();
  const el = speedEl(s, 0, { preferredQuality: 'hd1080', preferredFps: 30 });
  assert.equal(el.textContent, '... Mbps');
  assert.equal(el.style.color, '#E0E0E0');
});
