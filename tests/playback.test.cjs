const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');

const source = readFileSync('src/content/inject.js', 'utf8');
const ranges = (...items) => ({ length: items.length, start: i => items[i][0], end: i => items[i][1] });

function setup({ live = false, time = 120, pathname = '/watch', search = '', playlistItems = null } = {}) {
  let now = 20000;
  let nextId = 1;
  const timers = new Map();
  const listeners = new Map();
  const elements = new Map();
  function element() {
    const attrs = {};
    const elListeners = new Map();
    return {
      style: {}, dataset: {}, children: [], isConnected: true, parentNode: null,
      append(...children) { for (const c of children) { c.parentNode = this; this.children.push(c); } },
      appendChild(child) { this.append(child); return child; },
      insertBefore(child) { this.append(child); return child; },
      remove() {
        this.isConnected = false;
        if (this.parentNode) {
          const i = this.parentNode.children.indexOf(this);
          if (i !== -1) this.parentNode.children.splice(i, 1);
          this.parentNode = null;
        }
      },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k] ?? null; },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k); },
      addEventListener(type, fn) { elListeners.set(type, [...(elListeners.get(type) || []), fn]); },
      click() { (elListeners.get('click') || []).forEach(fn => fn({ stopPropagation() {} })); },
    };
  }
  const controls = element();
  const state = {
    controls,
    video: { ...element(), currentTime: time, readyState: 2, paused: false,
      seeking: false, ended: false, loop: false, duration: live ? Infinity : 600,
      buffered: ranges(), seekable: ranges([live ? 100 : 0, live ? 200 : 600]) },
    seeks: [], plays: 0, qualityChanges: [], ranges: [], playlistLoops: [], playedAt: [],
  };
  const player = {
    querySelector: () => state.video,
    classList: { contains: () => false },
    getAvailableQualityLevels: () => ['hd2160', 'hd1080', 'medium'],
    getVideoData: () => ({ video_id: 'one', isLive: live }),
    getPlayerResponse: () => ({ videoDetails: { isLive: live } }),
    setPlaybackQualityRange(min, max) { state.ranges.push([min, max]); },
    setPlaybackQuality(q) { state.qualityChanges.push(q); },
    seekTo(t) { state.seeks.push(t); },
    playVideo() { state.plays++; },
    setLoop(v) { state.playlistLoops.push(Boolean(v)); },
    playVideoAt(i) { state.playedAt.push(i); },
  };
  state.player = player;
  const document = {
    documentElement: element(),
    getElementById: id => id === 'movie_player' ? player : elements.get(id),
    querySelector: sel => sel.includes('video') ? state.video : sel === '.ytp-right-controls' ? controls : null,
    querySelectorAll: sel => sel.includes('ytd-playlist-panel-video-renderer') ? (state.playlistItems || []) : [state.video],
    createElement: element,
    createElementNS: (_ns, _tag) => element(),
    addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) || []), fn]); },
  };
  state.playlistItems = playlistItems;
  const windowListeners = new Map();
  const window = {
    addEventListener: (type, fn) => windowListeners.set(type, fn),
    dispatchEvent() {},
  };
  const location = { pathname, search };
  state.location = location;
  const addTimer = (fn, ms, repeat) => { const id = nextId++; timers.set(id, { fn, at: now + ms, ms, repeat }); return id; };
  vm.runInNewContext(source, {
    window, document, location, URLSearchParams, performance: { now: () => now },
    HTMLVideoElement: class {}, DOMException, CustomEvent: class {},
    MutationObserver: class { observe() {} disconnect() {} },
    PerformanceObserver: class { constructor(fn) { state.perf = fn; } observe() {} },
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
  // Bytes of videoplayback that arrived just now.
  state.download = bytes => state.perf?.({ getEntries: () => [{ name: 'https://x.googlevideo.com/videoplayback', transferSize: bytes }] });
  state.emit = (type, props = {}) => (listeners.get(type) || []).forEach(fn => fn({ target: state.video, ...props }));
  state.setSettings = (detail = {}) => windowListeners.get('yte:settings')({ detail });
  state.hud = (extra = {}) => {
    state.setSettings({ bufferHud: true, autoQuality: false, ...extra });
    return controls.children.find(c => c.className === 'yte-hud');
  };
  state.loopBtn = () => controls.children.find(c => c.className?.includes('yte-loop-btn'));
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
// mbps of effective throughput over the 10 s window; link is YouTube's estimate.
function speedEl(s, mbps, settings, link) {
  if (link) s.player.getStatsForNerds = () => ({ bandwidth_kbps: String(link * 1000) });
  s.hud(settings);
  if (mbps) s.download(mbps * 1e6 * 10 / 8);
  return s.hud(settings).children[1];
}

test('speed below the preferred quality bitrate is red', () => {
  const s = setup();
  const el = speedEl(s, 8, { preferredQuality: 'hd2160', preferredFps: 60 });
  assert.equal(el.textContent, '8.0 Mbps');
  assert.equal(el.style.color, '#ff6b6b');
  assert.match(el.dataset.tip, /30 Mbps.*2160p60/);
});

test('speed well above the preferred quality bitrate is green', () => {
  const s = setup();
  const el = speedEl(s, 70, { preferredQuality: 'hd2160', preferredFps: 60 });
  assert.equal(el.style.color, '#7CFC9B');
});

test('speed that meets the requirement is green', () => {
  const s = setup();
  const el = speedEl(s, 22, { preferredQuality: 'hd2160', preferredFps: 30 });
  assert.equal(el.style.color, '#7CFC9B');
  assert.match(el.dataset.tip, /20 Mbps.*2160p30/);
});

test('speed requirement is capped by the best quality the video offers', () => {
  const s = setup();
  s.player.getAvailableQualityLevels = () => ['hd1080', 'hd720', 'medium', 'auto'];
  const el = speedEl(s, 12, { preferredQuality: 'hd2160', preferredFps: 30 });
  assert.match(el.dataset.tip, /5 Mbps.*1080p30/);
  assert.equal(el.style.color, '#7CFC9B');
});

test('60 fps does not raise the requirement below 720p', () => {
  const s = setup();
  s.player.getAvailableQualityLevels = () => ['large', 'medium'];
  const el = speedEl(s, 1, { preferredQuality: 'large', preferredFps: 60 });
  assert.match(el.dataset.tip, /1\.1 Mbps.*480p$/);
});

test('unknown speed stays neutral', () => {
  const s = setup();
  const el = speedEl(s, 0, { preferredQuality: 'hd1080', preferredFps: 30 });
  assert.equal(el.textContent, '... Mbps');
  assert.equal(el.style.color, '#E0E0E0');
});

test('speed shows effective throughput, coloured by link headroom', () => {
  const s = setup();
  const el = speedEl(s, 15, { preferredQuality: 'hd2160', preferredFps: 60 }, 23);
  assert.equal(el.textContent, '15.0 Mbps');
  assert.equal(el.style.color, '#FFD93D');
  assert.match(el.dataset.tip, /^Link 23\.0 Mbps · .*30 Mbps/);
});

test('rate-limited effective speed stays green on a fast link', () => {
  const s = setup();
  s.video.buffered = ranges([100, 125]);
  const el = speedEl(s, 15, { preferredQuality: 'hd2160', preferredFps: 60 }, 70);
  assert.equal(el.textContent, '15.0 Mbps');
  assert.equal(el.style.color, '#7CFC9B');
});

// ─── Buffer colour on live streams ───────────────────────────────────────────
// setup({ live: true }) puts the edge at 200; the playhead sits at time.
test('live buffer that reaches the edge is healthy', () => {
  const s = setup({ live: true, time: 197 });
  s.video.buffered = ranges([190, 199.5]);
  const el = s.hud().children[0];
  assert.match(el.textContent, /healthy 2\.5s/);
  assert.equal(el.style.color, '#9CE37D');
});

test('live buffer far from the edge uses the normal thresholds', () => {
  const s = setup({ live: true, time: 170 });
  s.video.buffered = ranges([165, 172]);
  const el = s.hud().children[0];
  assert.match(el.textContent, /critical 2\.0s/);
  assert.equal(el.style.color, '#ff6b6b');
});

test('live with an empty buffer at the edge is not healthy', () => {
  const s = setup({ live: true, time: 199.8 });
  s.video.buffered = ranges([190, 199.8]);
  assert.equal(s.hud().children[0].style.color, '#ff6b6b');
});

test('speed just below the requirement is yellow', () => {
  const s = setup();
  const el = speedEl(s, 16, { preferredQuality: 'hd2160', preferredFps: 30 });
  assert.equal(el.style.color, '#FFD93D');
});

// ─── Fallback floor ──────────────────────────────────────────────────────────
// setup() offers hd2160, hd1080 and medium.
async function quality(settings, available) {
  const s = setup();
  if (available) s.player.getAvailableQualityLevels = () => available;
  s.hud({ autoQuality: true, autoQualityFallback: true, ...settings });
  await s.advance(0);
  return s;
}

test('fallback steps down to the highest level above the floor', async () => {
  const s = await quality({ preferredQuality: 'hd1440', minQuality: 'hd720' });
  assert.deepEqual(s.qualityChanges, ['hd1080']);
});

test('fallback leaves YouTube alone when nothing is above the floor', async () => {
  const s = await quality({ preferredQuality: 'hd1440', minQuality: 'hd720' }, ['hd2160', 'medium']);
  assert.deepEqual(s.qualityChanges, []);
});

test('no limit falls back to any lower level', async () => {
  const s = await quality({ preferredQuality: 'hd1440', minQuality: '' }, ['hd2160', 'medium']);
  assert.deepEqual(s.qualityChanges, ['medium']);
});

test('fallback off never steps down', async () => {
  const s = await quality({ preferredQuality: 'hd1440', autoQualityFallback: false });
  assert.deepEqual(s.qualityChanges, []);
});

test('a floor above the preferred quality acts as no fallback', async () => {
  const s = await quality({ preferredQuality: 'hd1440', minQuality: 'hd2160' });
  assert.deepEqual(s.qualityChanges, []);
});

test('stall rescue keeps ABR above the floor', async () => {
  const s = await quality({ preferredQuality: 'hd2160', minQuality: 'hd1080' });
  await s.advance(9000);
  assert.ok(s.seeks.length > 0);
  assert.deepEqual(s.ranges.at(-1), ['hd1080', 'hd2160']);
  assert.equal(s.qualityChanges.at(-1), 'hd1080');
});

test('stall rescue with the floor at the preferred level does not step down', async () => {
  const s = await quality({ preferredQuality: 'hd2160', minQuality: 'hd2160' });
  await s.advance(9000);
  assert.ok(s.seeks.length > 0);
  assert.deepEqual(s.ranges.at(-1), ['hd2160', 'hd2160']);
  assert.ok(s.qualityChanges.every(q => q === 'hd2160'));
});

test('stall rescue with fallback off keeps the preferred pin', async () => {
  const s = await quality({ preferredQuality: 'hd2160', autoQualityFallback: false });
  await s.advance(9000);
  assert.ok(s.seeks.length > 0);
  assert.ok(s.ranges.every(([min, max]) => min === 'hd2160' && max === 'hd2160'));
  assert.ok(s.qualityChanges.every(q => q === 'hd2160'));
});

// ─── Live delay accuracy (Stats for nerds + getProgressState) ────────────────
test('live HUD prefers YouTube live_latency_secs over MSE video.seekable', () => {
  const s = setup({ live: true, time: 197 });
  // MSE without setLiveSeekableRange: video.seekable mirrors video.buffered (only 2.5s).
  s.video.buffered = ranges([190, 199.5]);
  s.video.seekable = ranges([190, 199.5]);
  s.player.getStatsForNerds = () => ({ live_latency_secs: '15.42s', live_latency_style: '' });
  s.player.getProgressState = () => ({ seekableStart: 0, seekableEnd: 200, current: 197, isAtLiveHead: true });
  const hud = s.hud();
  assert.match(hud.children[2].textContent, /Live delay.*15\.4s/);
  // Buffer reaches the live head (room = 3s, buf = 2.5s) -> still healthy green.
  assert.equal(hud.children[0].style.color, '#9CE37D');
});

test('live HUD falls back to getProgressState DVR lag when rewound behind live head', () => {
  const s = setup({ live: true, time: 180 });
  // Under MSE, video.seekable only mirrors local buffer (2s ahead), NOT the live edge at 360.
  s.video.buffered = ranges([175, 182]);
  s.video.seekable = ranges([175, 182]);
  // YouTube drops live_latency_secs to 0.00s when rewound in DVR.
  s.player.getStatsForNerds = () => ({ live_latency_secs: '0.00s', live_latency_style: '' });
  s.player.getProgressState = () => ({ seekableStart: 0, seekableEnd: 360, current: 180, isAtLiveHead: false });
  const hud = s.hud();
  assert.match(hud.children[2].textContent, /Live delay.*180\.0s/);
  // 2s buffer while 180s behind live must be critical red, NOT falsely healthy green.
  assert.equal(hud.children[0].style.color, '#ff6b6b');
});

test('live HUD ignores stale live_latency_secs while rewound behind live head', () => {
  const s = setup({ live: true, time: 180 });
  s.player.getStatsForNerds = () => ({ live_latency_secs: '14.00s', live_latency_style: '' });
  s.player.getProgressState = () => ({ seekableStart: 0, seekableEnd: 300, current: 180, isAtLiveHead: false });
  assert.match(s.hud().children[2].textContent, /Live delay.*120\.0s/);
});

test('live HUD ignores hidden live_latency_secs and falls back to getProgressState', () => {
  const s = setup({ live: true, time: 195 });
  s.player.getStatsForNerds = () => ({ live_latency_secs: '99.00s', live_latency_style: 'display:none' });
  s.player.getProgressState = () => ({ seekableStart: 0, seekableEnd: 200, current: 195, isAtLiveHead: true });
  assert.match(s.hud().children[2].textContent, /Live delay.*5\.0s/);
});

test('live stall recovery uses getProgressState DVR window over MSE buffered seekable', async () => {
  const s = setup({ live: true, time: 180 });
  // MSE seekable only covers a tiny buffered chunk after a stall reset,
  // while the real DVR window from getProgressState still includes 180.
  s.video.seekable = ranges([250, 260]);
  s.player.getProgressState = () => ({ seekableStart: 100, seekableEnd: 300, current: 180, isAtLiveHead: false });
  await s.advance(9000);
  assert.equal(s.seeks[0], 180);
});

// ─── Single-video & playlist loop button ─────────────────────────────────────
test('loop button is disabled by default until enabled in settings', async () => {
  const s = setup();
  await s.advance(2000);
  assert.equal(s.loopBtn(), undefined);
});

test('loop button toggles video.loop and updates aria-pressed', () => {
  const s = setup();
  s.setSettings({ bufferHud: false, autoQuality: false, loopButton: true });
  const btn = s.loopBtn();
  assert.ok(btn);
  assert.equal(btn.getAttribute('aria-pressed'), 'false');
  assert.equal(s.video.loop, false);

  btn.click();
  assert.equal(s.video.loop, true);
  assert.equal(btn.getAttribute('aria-pressed'), 'true');
  assert.equal(btn.getAttribute('aria-label'), 'Single-video loop');
  assert.equal(btn.dataset.loopMode, 'one');

  btn.click();
  assert.equal(s.video.loop, false);
  assert.equal(btn.getAttribute('aria-pressed'), 'false');
  assert.equal(btn.getAttribute('aria-label'), 'Loop: Off');
  assert.equal(btn.dataset.loopMode, 'off');
});

test('disabling loopButton setting removes button and turns off active loop', () => {
  const s = setup();
  s.setSettings({ bufferHud: false, autoQuality: false, loopButton: true });
  s.loopBtn().click();
  assert.equal(s.video.loop, true);

  s.setSettings({ bufferHud: false, autoQuality: false, loopButton: false });
  assert.equal(s.loopBtn(), undefined);
  assert.equal(s.video.loop, false);
});

test('loop button hides on live streams and does not enable video.loop', () => {
  const s = setup({ live: true });
  s.setSettings({ bufferHud: false, autoQuality: false, loopButton: true });
  const btn = s.loopBtn();
  assert.ok(btn);
  assert.equal(btn.hidden, true);
  btn.click();
  assert.equal(s.video.loop, false);
});

test('loop resets when navigating to another video or changing video_id', async () => {
  const s = setup();
  s.setSettings({ bufferHud: false, autoQuality: false, loopButton: true });
  s.loopBtn().click();
  assert.equal(s.video.loop, true);

  s.emit('yt-navigate-start');
  assert.equal(s.video.loop, false);
  assert.equal(s.loopBtn().getAttribute('aria-pressed'), 'false');

  // Also resets when video_id changes without navigation events.
  s.emit('yt-navigate-finish');
  s.loopBtn().click();
  assert.equal(s.video.loop, true);
  s.player.getVideoData = () => ({ video_id: 'two', isLive: false });
  await s.advance(1000);
  assert.equal(s.video.loop, false);
  assert.equal(s.loopBtn().getAttribute('aria-pressed'), 'false');
});

test('loop suspends during ads without losing state and resumes after the ad', async () => {
  const s = setup();
  let adShowing = false;
  s.player.classList.contains = name => name === 'ad-showing' && adShowing;
  s.player.getVideoData = () => ({ video_id: adShowing ? 'ad_id' : 'one', isLive: false });

  s.setSettings({ bufferHud: false, autoQuality: false, loopButton: true });
  s.loopBtn().click();
  assert.equal(s.video.loop, true);

  // Mid-roll ad starts with its own video_id: must NOT loop the ad.
  adShowing = true;
  await s.advance(1000);
  assert.equal(s.video.loop, false);
  assert.equal(s.loopBtn().getAttribute('aria-pressed'), 'true');

  // Ad ends: loop resumes automatically on the main video.
  adShowing = false;
  await s.advance(1000);
  assert.equal(s.video.loop, true);
});

test('clicking loop during a pre-roll ad arms loop for the main video without looping the ad', async () => {
  const s = setup();
  let adShowing = true;
  s.player.classList.contains = name => name === 'ad-showing' && adShowing;
  s.player.getVideoData = () => ({ video_id: adShowing ? 'ad_id' : 'one', isLive: false });

  s.setSettings({ bufferHud: false, autoQuality: false, loopButton: true });
  s.loopBtn().click();
  assert.equal(s.video.loop, false);
  assert.equal(s.loopBtn().getAttribute('aria-pressed'), 'true');

  adShowing = false;
  await s.advance(1000);
  assert.equal(s.video.loop, true);
});

test('loop re-asserts video.loop after YouTube replaces the video element', async () => {
  const s = setup();
  s.setSettings({ bufferHud: false, autoQuality: false, loopButton: true });
  s.loopBtn().click();
  assert.equal(s.video.loop, true);

  s.video = { ...s.video, loop: false };
  await s.advance(1000);
  assert.equal(s.video.loop, true);
});

test('loop safety net restarts playback if ended fires while loop is active', () => {
  const s = setup();
  s.setSettings({ bufferHud: false, autoQuality: false, loopButton: true });
  s.loopBtn().click();
  s.video.loop = false; // simulate YouTube clearing loop right before end
  s.emit('ended');
  assert.equal(s.video.loop, true);
  assert.equal(s.seeks.at(-1), 0);
  assert.equal(s.plays, 1);
});

test('loop button is not injected on YouTube Shorts pages', () => {
  const s = setup({ pathname: '/shorts/abc123' });
  s.setSettings({ bufferHud: false, autoQuality: false, loopButton: true });
  assert.equal(s.loopBtn(), undefined);
});

test('playlist loop button cycles off -> single-video -> playlist -> off', () => {
  const s = setup({ search: '?v=one&list=PL123' });
  s.player.getPlaylistId = () => 'PL123';
  s.setSettings({ bufferHud: false, autoQuality: false, loopButton: true });
  const btn = s.loopBtn();
  const iconPath = btn.children[0].children[0];
  const onePath = iconPath.getAttribute('d');

  // 1st click: single-video loop
  btn.click();
  assert.equal(btn.dataset.loopMode, 'one');
  assert.equal(s.video.loop, true);
  assert.equal(s.playlistLoops.at(-1), false);
  assert.equal(btn.getAttribute('aria-label'), 'Single-video loop');

  // 2nd click: playlist loop
  btn.click();
  assert.equal(btn.dataset.loopMode, 'all');
  assert.equal(s.video.loop, false);
  assert.equal(s.playlistLoops.at(-1), true);
  assert.equal(btn.getAttribute('aria-pressed'), 'true');
  assert.equal(btn.getAttribute('aria-label'), 'Playlist loop');
  assert.notEqual(iconPath.getAttribute('d'), onePath);

  // 3rd click: off
  btn.click();
  assert.equal(btn.dataset.loopMode, 'off');
  assert.equal(s.video.loop, false);
  assert.equal(s.playlistLoops.at(-1), false);
  assert.equal(btn.getAttribute('aria-pressed'), 'false');
  assert.equal(iconPath.getAttribute('d'), onePath);
});

test('playlist loop persists within the same playlist and resets on leaving', () => {
  let pid = 'PL123';
  const s = setup({ search: '?v=one&list=PL123' });
  s.player.getPlaylistId = () => pid;
  s.setSettings({ bufferHud: false, autoQuality: false, loopButton: true });
  const btn = s.loopBtn();
  btn.click(); // one
  btn.click(); // all
  assert.equal(btn.dataset.loopMode, 'all');

  // Navigate to next video in the same playlist -> stays in playlist loop.
  s.emit('yt-navigate-start');
  s.location.search = '?v=two&list=PL123';
  s.player.getVideoData = () => ({ video_id: 'two', isLive: false });
  s.emit('yt-navigate-finish');
  assert.equal(btn.dataset.loopMode, 'all');
  assert.equal(s.playlistLoops.at(-1), true);

  // Leave playlist -> resets to off.
  s.emit('yt-navigate-start');
  pid = null;
  s.location.search = '?v=three';
  s.player.getVideoData = () => ({ video_id: 'three', isLive: false });
  s.emit('yt-navigate-finish');
  assert.equal(btn.dataset.loopMode, 'off');
  assert.equal(s.playlistLoops.at(-1), false);
});

test('playlist loop wraps back to first item on ended at the last video', () => {
  const s = setup({ search: '?v=two&list=PL123' });
  s.player.getPlaylistId = () => 'PL123';
  s.player.getPlaylist = () => ['one', 'two'];
  let idx = 0;
  s.player.getPlaylistIndex = () => idx;
  s.setSettings({ bufferHud: false, autoQuality: false, loopButton: true });
  const btn = s.loopBtn();
  btn.click(); // one
  btn.click(); // all

  // Not at the last item -> let YouTube advance normally.
  s.emit('ended');
  assert.deepEqual(s.playedAt, []);

  // At the last item -> wrap back to index 0.
  idx = 1;
  s.emit('ended');
  assert.deepEqual(s.playedAt, [0]);
});

test('playlist loop falls back to clicking first Polymer panel item at end', () => {
  let clicked = 0;
  const firstItem = { hasAttribute: () => false, querySelector: () => ({ click: () => { clicked++; } }) };
  const lastItem = { hasAttribute: a => a === 'selected', querySelector: () => ({ click() {} }) };
  const s = setup({ search: '?v=two&list=PL123', playlistItems: [firstItem, lastItem] });
  s.setSettings({ bufferHud: false, autoQuality: false, loopButton: true });
  const btn = s.loopBtn();
  btn.click(); // one
  btn.click(); // all

  s.emit('ended');
  assert.equal(clicked, 1);
});

test('disabling loopButton while in playlist loop resets player.setLoop(false)', () => {
  const s = setup({ search: '?v=one&list=PL123' });
  s.player.getPlaylistId = () => 'PL123';
  s.setSettings({ bufferHud: false, autoQuality: false, loopButton: true });
  const btn = s.loopBtn();
  btn.click(); // one
  btn.click(); // all
  assert.equal(s.playlistLoops.at(-1), true);

  s.setSettings({ bufferHud: false, autoQuality: false, loopButton: false });
  assert.equal(s.loopBtn(), undefined);
  assert.equal(s.playlistLoops.at(-1), false);
});
