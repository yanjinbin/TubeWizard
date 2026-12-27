// ─── MAIN world script ────────────────────────────────────────────────────────
// Runs in the page's JavaScript context, so it CAN call YouTube's player API
// (movie_player.getAvailableQualityLevels / setPlaybackQuality / ...) and patch
// HTMLVideoElement.prototype in the world where YouTube actually invokes it.
// Settings arrive from the isolated content script via CustomEvents.

(() => {
  const QUALITY_ORDER = [
    "hd4320", "hd2160", "hd1440", "hd1080p", "hd1080", "hd720", "large", "medium", "small", "tiny",
  ];

  let settings = {
    singlePlayback: true,
    disablePip: true,
    autoQuality: true,
    preferredQuality: "hd2160",
    preferredFps: 60,
    autoQualityFallback: true,
    minQuality: "",
    theaterMode: true,
    bufferHud: true,
    autoplay: false,
    loopButton: false,
    hideContinueWatching: true,
  };

  let pipInstalled = false;

  // ─── Settings sync with isolated world ─────────────────────────────────────
  window.addEventListener("yte:settings", (e) => {
    settings = e.detail;
    installPipBlock();      // idempotent
    scheduleQuality();      // re-apply if autoQuality just got enabled
    scheduleTheater();      // re-apply theater preference
    scheduleHud();          // toggle buffer/speed HUD
    scheduleLoopButton();   // toggle single-video loop button
    scheduleAutoplayBlock();// sync YouTube's "autoplay next" toggle
    applyContinueWatchingStyle();
  });

  // ─── Feature 2: disable Picture-in-Picture ─────────────────────────────────
  function installPipBlock() {
    if (pipInstalled) return;
    pipInstalled = true;

    const orig = HTMLVideoElement.prototype.requestPictureInPicture;
    HTMLVideoElement.prototype.requestPictureInPicture = function () {
      if (settings.disablePip) {
        return Promise.reject(new DOMException("Disabled by TubeWizard", "NotAllowedError"));
      }
      return orig.call(this);
    };

    const applyAttr = () =>
      document.querySelectorAll("video").forEach((v) => {
        v.disablePictureInPicture = !!settings.disablePip;
      });
    applyAttr();
    new MutationObserver(applyAttr).observe(document.documentElement, {
      childList: true, subtree: true,
    });

    const style = document.createElement("style");
    style.id = "yte-pip-style";
    style.textContent = `.ytp-pip-button { display: none !important; }`;
    document.documentElement.appendChild(style);
  }

  // ─── Feature 3: Auto HD + FPS ──────────────────────────────────────────────
  function scheduleQuality() {
    if (!settings.autoQuality) return;
    waitForPlayer().then(attachQualityListener);
  }

  function waitForPlayer() {
    return new Promise((resolve) => {
      const existing = getPlayer();
      if (existing) return resolve(existing);
      const observer = new MutationObserver(() => {
        const player = getPlayer();
        if (player) { observer.disconnect(); resolve(player); }
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    });
  }

  function attachQualityListener(player) {
    const video = player.querySelector("video") ?? document.querySelector("video");
    if (!video) return;

    const apply = () => applyQuality(player);

    if (video.readyState >= 1 /* HAVE_METADATA */) {
      apply();
    } else {
      video.addEventListener("loadedmetadata", apply, { once: true });
    }
    // YouTube can reset quality once the buffer fills; re-apply on first canplay.
    video.addEventListener("canplay", apply, { once: true });
  }

  function applyQuality(player, forceStepDown) {
    if (!settings.autoQuality) return;
    const available = player.getAvailableQualityLevels?.();
    if (!available?.length) return;

    const target = pickBestQuality(available);
    if (!target) return;

    const allowed = allowedLevels(available, target);
    if (!qualityRelaxed || !allowed) {
      // Pin min = max to hold the preferred quality.
      player.setPlaybackQualityRange?.(target, target);
      player.setPlaybackQuality?.(target);
      return;
    }

    // Relaxed by the stall watchdog: lower the minimum to the floor so ABR can
    // step down to keep playback alive on a weak connection. Never re-pin the
    // preferred quality — that would undo the relaxation and re-stall the video.
    player.setPlaybackQualityRange?.(allowed[allowed.length - 1], target);
    if (forceStepDown && allowed.length > 1) {
      // Nudge the live stream one notch below the preferred level so the
      // rescue re-fetch doesn't restart at the heavy rendition.
      player.setPlaybackQuality?.(allowed[1]);
    }
  }

  // Index in QUALITY_ORDER of the lowest level fallback may use: the chosen
  // floor, never above the preferred level. null when fallback is off.
  function floorIndex() {
    if (!settings.autoQualityFallback) return null;
    const pref = QUALITY_ORDER.indexOf(settings.preferredQuality);
    const floor = QUALITY_ORDER.indexOf(settings.minQuality);
    return floor === -1 ? QUALITY_ORDER.length - 1 : Math.max(floor, pref);
  }

  // Available levels from `from` down to the floor, high→low; null when
  // fallback is off.
  function allowedLevels(available, from) {
    const floor = floorIndex();
    if (floor === null) return null;
    const top = QUALITY_ORDER.indexOf(from);
    return QUALITY_ORDER.slice(top, floor + 1).filter((q) => available.includes(q));
  }

  function getPlayer() {
    const el =
      document.getElementById("movie_player") ||
      document.querySelector(".html5-video-player");
    if (!el || typeof el.getAvailableQualityLevels !== "function") return null;
    return el;
  }

  function getVideo(player) {
    return player?.querySelector("video.html5-main-video") ?? player?.querySelector("video");
  }

  function isLive(player, video) {
    // isLiveContent also marks archived streams, so do not use it here.
    try {
      return player?.getVideoData?.()?.isLive === true || video.duration === Infinity;
    } catch {
      return video.duration === Infinity;
    }
  }

  function liveProgress(player) {
    try {
      const p = player?.getProgressState?.();
      if (!p) return null;
      const start = Number(p.seekableStart);
      const end = Number(p.seekableEnd);
      const current = Number(p.current);
      if (!Number.isFinite(end) || end <= 0) return null;
      return {
        start: Number.isFinite(start) && start >= 0 && start < end ? start : 0,
        end,
        current: Number.isFinite(current) ? current : null,
        isAtLiveHead: typeof p.isAtLiveHead === "boolean" ? p.isAtLiveHead : null,
      };
    } catch { return null; }
  }

  function seekableRanges(video) {
    try {
      const ranges = video.seekable;
      return Array.from({ length: ranges.length }, (_, i) => [ranges.start(i), ranges.end(i)])
        .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start);
    } catch { return []; }
  }

  function liveSeekableRanges(player, video) {
    const p = liveProgress(player);
    if (p && p.end > p.start) return [[p.start, p.end]];
    return seekableRanges(video);
  }

  function recoveryTime(player, video, time, live) {
    if (!live) return time;
    const ranges = liveSeekableRanges(player, video);
    for (const [start, end] of ranges) {
      if (time <= end) return Math.max(start, time);
    }
    return ranges.length ? ranges[ranges.length - 1][1] : null;
  }

  function pickBestQuality(available) {
    // `available` is already ordered high→low by YouTube. Match the user's
    // preferred resolution; the fps dimension can't be chosen via
    // setPlaybackQuality (YouTube auto-selects the highest fps for a label).
    const preferredIdx = QUALITY_ORDER.indexOf(settings.preferredQuality);
    if (preferredIdx === -1) return available[0] ?? null;

    // Exact match available → use it.
    if (available.includes(settings.preferredQuality)) {
      return settings.preferredQuality;
    }

    // No exact match: step down from preferred, never up and never below the
    // floor. Without fallback, or with nothing in range, leave YouTube's choice.
    return allowedLevels(available, settings.preferredQuality)?.[0] ?? null;
  }

  // ─── Theater (wide) mode ───────────────────────────────────────────────────
  function scheduleTheater() {
    if (!settings.theaterMode) return;
    waitForWatchFlexy().then(applyTheater);
  }

  function waitForWatchFlexy() {
    return new Promise((resolve) => {
      const existing = document.querySelector("ytd-watch-flexy");
      if (existing) return resolve(existing);
      const observer = new MutationObserver(() => {
        const el = document.querySelector("ytd-watch-flexy");
        if (el) { observer.disconnect(); resolve(el); }
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    });
  }

  function applyTheater(flexy) {
    if (!settings.theaterMode) return;
    // Already in theater mode → nothing to do.
    if (flexy.hasAttribute("theater")) return;
    // The size button toggles default ⇄ theater. Click it to switch.
    const btn = document.querySelector(".ytp-size-button");
    if (btn) btn.click();
  }

  // ─── Buffer + Speed HUD (embedded in the player control bar) ────────────────
  // Adapted from the "YouTube 缓冲 + 速度 HUD" userscript. Instead of a draggable
  // floating overlay, the readout is inserted into .ytp-right-controls so it sits
  // at the right side of the control bar, just after YouTube's own buttons.
  let speedObserverStarted = false;
  let hudEl = null, hudBuf = null, hudSpd = null, hudDelay = null, hudTimer = null;
  let hudTip = null, hudTipFor = null;

  // Rolling log of {t, bytes} for videoplayback fetches. Bytes are counted when
  // a response ends, so the window spans several multi-second segments.
  const WINDOW_MS = 10000;
  const byteLog = [];

  // Zero extra I/O: record bytes downloaded per videoplayback request, timestamped
  // by wall-clock arrival, so we can average throughput over a real time window.
  // The same arrivals feed `lastDataAt`, the stall watchdog's ground truth for
  // "the connection is alive" — chunks can arrive seconds apart on a slow link
  // even though the buffer is growing, and that must not look like a stall.
  function startSpeedObserver() {
    if (speedObserverStarted) return;
    speedObserverStarted = true;
    try {
      new PerformanceObserver((list) => {
        const now = performance.now();
        for (const e of list.getEntries()) {
          if (!/videoplayback/.test(e.name)) continue;
          const bytes = e.transferSize || e.encodedBodySize || 0;
          if (bytes > 0) {
            byteLog.push({ t: now, bytes });
            lastDataAt = Math.max(lastDataAt, now);
          }
        }
      }).observe({ type: "resource", buffered: true });
    } catch { /* PerformanceObserver unsupported */ }
  }

  // YouTube's link estimate ("Connection Speed" in Stats for nerds): throughput
  // while a request is in flight. It ignores the idle gaps between requests
  // (latency, SABR rate limiting), so it can sit well above what actually
  // arrives. Returns bits/sec or null.
  function getYtBandwidthBps(stats) {
    if (!stats) return null;
    // Across player versions the field has been bandwidth_kbps / bandwidthKbps,
    // value like "25261.624" (kbps) — sometimes with thousands separators/units.
    const raw = stats.bandwidth_kbps ?? stats.bandwidthKbps ?? stats.bandwidth;
    if (raw == null) return null;
    const kbps = parseFloat(String(raw).replace(/[^0-9.]/g, ""));
    return kbps > 0 ? kbps * 1000 : null;
  }

  // YouTube's "Live Latency" in Stats for nerds: real end-to-end delay behind
  // the broadcast, sampled from wall clock minus segment ingestion time.
  // Returns seconds or null when unavailable (YouTube reports "0.00s" before a
  // sample arrives or while rewound behind the live head).
  function getYtLiveLatencySec(stats) {
    if (!stats || stats.live_latency_style === "display:none") return null;
    const raw = stats.live_latency_secs ?? stats.liveLatencySecs ?? stats.live_latency;
    if (raw == null) return null;
    const sec = parseFloat(String(raw).replace(/,/g, ""));
    return Number.isFinite(sec) && sec > 0 ? sec : null;
  }

  // Effective throughput: bytes that actually arrived over the last WINDOW_MS
  // of wall-clock time, gaps included.
  function getWindowBps() {
    const cutoff = performance.now() - WINDOW_MS;
    let bytes = 0;
    while (byteLog.length && byteLog[0].t < cutoff) byteLog.shift();
    for (const e of byteLog) bytes += e.bytes;
    if (bytes === 0) return 0;
    return (bytes * 8) / (WINDOW_MS / 1000);
  }


  // Labels are injected from the isolated world (chrome.i18n); fall back to en.
  const HUD_FALLBACK = {
    ample: "Buffer ample", healthy: "Buffer healthy", ok: "Buffer ok",
    low: "Buffer low", danger: "Buffer critical",
    liveDelay: "Live delay", link: "Link",
    liveDelayHint: "YouTube live latency (falls back to time behind the live edge when rewound or unavailable).",
    loopOff: "Loop: Off", loopOn: "Single-video loop", loopPlaylist: "Playlist loop",
  };
  // room: seconds between the playhead and the live edge, null for VOD. A live
  // stream cannot buffer past the edge, so a buffer that reaches it is full
  // even when it is only a few seconds long.
  function describeBuf(buf, room) {
    const L = settings._hud || HUD_FALLBACK;
    if (room != null && buf >= 1 && buf < 15 && buf >= room - 1) {
      return { txt: `${L.healthy} ${buf.toFixed(buf >= 8 ? 0 : 1)}s`, color: "#9CE37D" };
    }
    if (buf >= 30) return { txt: `${L.ample} ${buf.toFixed(0)}s`, color: "#7CFC9B" };
    if (buf >= 15) return { txt: `${L.healthy} ${buf.toFixed(0)}s`, color: "#9CE37D" };
    if (buf >= 8)  return { txt: `${L.ok} ${buf.toFixed(0)}s`, color: "#FFD93D" };
    if (buf >= 4)  return { txt: `${L.low} ${buf.toFixed(1)}s`, color: "#FFA64D" };
    return { txt: `${L.danger} ${buf.toFixed(1)}s`, color: "#ff6b6b" };
  }
  const fmtBps = (b) => (!b ? "... Mbps" : `${(b / 1e6).toFixed(1)} Mbps`);

  // Sustained bitrate (Mbps, 30 fps) needed to hold each quality without
  // rebuffering. Based on YouTube's recommended connection speeds; levels
  // YouTube does not publish are interpolated from typical VP9/AV1 streams.
  const QUALITY_MBPS = {
    hd4320: 50, hd2160: 20, hd1440: 10, hd1080p: 8, hd1080: 5,
    hd720: 2.5, large: 1.1, medium: 0.7, small: 0.5, tiny: 0.3,
  };
  const QUALITY_LABEL = {
    hd4320: "4320p", hd2160: "2160p", hd1440: "1440p", hd1080p: "1080p+", hd1080: "1080p",
    hd720: "720p", large: "480p", medium: "360p", small: "240p", tiny: "144p",
  };
  const HIGH_FPS_FACTOR = 1.5; // 60 fps renditions exist only at 720p and up

  // The quality the user actually aims for on this video: the preferred level,
  // capped by the best one the video offers.
  function targetQuality(player) {
    const pref = settings.preferredQuality;
    const idx = QUALITY_ORDER.indexOf(pref);
    if (idx === -1) return null;
    const available = player?.getAvailableQualityLevels?.();
    if (!available?.length) return pref;
    return QUALITY_ORDER.slice(idx).find((q) => available.includes(q)) ?? pref;
  }

  function requiredSpeed(player) {
    const q = targetQuality(player);
    if (!q) return null;
    const hfrCapable = QUALITY_ORDER.indexOf(q) <= QUALITY_ORDER.indexOf("hd720");
    const highFps = hfrCapable && Number(settings.preferredFps) >= 60;
    const mbps = QUALITY_MBPS[q] * (highFps ? HIGH_FPS_FACTOR : 1);
    const fps = hfrCapable ? (highFps ? "60" : "30") : "";
    return { bps: mbps * 1e6, label: `≥ ${+mbps.toFixed(1)} Mbps · ${QUALITY_LABEL[q]}${fps}` };
  }

  // The required speeds are YouTube's recommendations and already include
  // headroom over the stream bitrate, so meeting one is enough for green.
  // ≥0.75× usually holds with a short buffer, ≥0.5× rebuffers at times, below
  // that the preferred quality cannot be held.
  function speedColor(bps, need) {
    if (!bps || !need) return "#E0E0E0";
    const r = bps / need;
    if (r >= 1) return "#7CFC9B";
    if (r >= 0.75) return "#FFD93D";
    if (r >= 0.5) return "#FFA64D";
    return "#ff6b6b";
  }

  function scheduleHud() {
    if (!settings.bufferHud) { removeHud(); return; }
    startSpeedObserver();
    if (!hudTimer) hudTimer = setInterval(hudTick, 1000);
    ensureHud();
    hudTick();
  }

  function ensureHud() {
    const rightControls = document.querySelector(".ytp-right-controls");
    if (!rightControls) return false;          // control bar not ready yet
    if (hudEl && hudEl.isConnected) return true;

    hudEl = document.createElement("div");
    hudEl.className = "yte-hud";
    hudEl.style.cssText = [
      "display:inline-flex", "align-items:center", "gap:8px", "height:100%",
      "padding:0 10px", "vertical-align:top", "white-space:nowrap",
      "font:600 12px/1 ui-monospace,Menlo,monospace",
      "text-shadow:0 0 3px #000,0 1px 2px #000",
    ].join(";");
    hudBuf = document.createElement("span");
    hudSpd = document.createElement("span");
    hudSpd.style.color = "#E0E0E0";
    hudDelay = document.createElement("span");
    hudDelay.style.color = "#E0E0E0";
    hudEl.append(hudBuf, hudSpd, hudDelay);
    for (const el of [hudSpd, hudDelay]) {
      el.addEventListener("mouseenter", () => showHudTip(el));
      el.addEventListener("mouseleave", hideHudTip);
    }
    // Prepend → sits at the left edge of the right-side controls, right after
    // YouTube's left-side play/volume/time group.
    rightControls.insertBefore(hudEl, rightControls.firstChild);
    return true;
  }

  // The native title tooltip does not show over the player, so draw our own,
  // above the hovered readout and inside the player box.
  function showHudTip(el) {
    const player = getPlayer();
    const text = el.dataset.tip;
    if (!player || !text) { hideHudTip(); return; }
    if (!hudTip || !hudTip.isConnected) {
      hudTip = document.createElement("div");
      hudTip.className = "yte-hud-tip";
      hudTip.style.cssText = [
        "position:absolute", "z-index:1002", "max-width:320px", "padding:5px 9px",
        "border-radius:4px", "background:rgba(28,28,28,.9)", "color:#fff",
        "font:500 12px/1.4 Roboto,Arial,sans-serif", "white-space:normal",
        "pointer-events:none",
      ].join(";");
      player.appendChild(hudTip);
    }
    hudTipFor = el;
    hudTip.textContent = text;
    hudTip.hidden = false;
    const box = player.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const w = hudTip.offsetWidth;
    const center = r.left - box.left + r.width / 2;
    hudTip.style.left = `${Math.max(8, Math.min(center - w / 2, box.width - w - 8))}px`;
    hudTip.style.bottom = `${box.bottom - r.top + 8}px`;
  }

  function hideHudTip() {
    hudTipFor = null;
    if (hudTip) hudTip.hidden = true;
  }

  function removeHud() {
    if (hudTipFor && hudTipFor !== loopBtn) hideHudTip();
    if (hudEl) { hudEl.remove(); hudEl = null; }
    if (hudTimer) { clearInterval(hudTimer); hudTimer = null; }
  }

  function hudTick() {
    if (!settings.bufferHud) { removeHud(); return; }
    if (!ensureHud()) return;

    const player = getPlayer();
    const v = getVideo(player);
    if (!v) { hudEl.style.display = "none"; return; }
    hudEl.style.display = "inline-flex";

    let buf = 0;
    try {
      for (let i = 0; i < v.buffered.length; i++) {
        if (v.buffered.start(i) <= v.currentTime + 0.1 &&
            v.currentTime <= v.buffered.end(i) + 0.1) {
          buf = Math.max(0, v.buffered.end(i) - v.currentTime);
          break;
        }
      }
    } catch { /* buffered may throw mid-seek */ }

    const live = isLive(player, v);
    const stats = player?.getStatsForNerds?.() ?? null;
    const prog = live ? liveProgress(player) : null;
    // Distance from playhead to YouTube's live head. Prefer getProgressState():
    // under MSE without setLiveSeekableRange(), video.seekable only mirrors the
    // local buffer and neither reflects the DVR window nor true distance to live.
    let room = null;
    if (live) {
      if (prog && prog.current !== null) {
        room = Math.max(0, prog.end - prog.current);
      } else {
        const ranges = seekableRanges(v);
        const edge = ranges.length ? ranges[ranges.length - 1][1] : null;
        if (edge !== null && Number.isFinite(v.currentTime) && v.readyState >= 1) {
          room = Math.max(0, edge - v.currentTime);
        }
      }
    }

    const d = describeBuf(buf, room);
    hudBuf.textContent = d.txt;
    hudBuf.style.color = d.color;
    const bps = getWindowBps();
    const link = getYtBandwidthBps(stats);
    const need = requiredSpeed(player);
    hudSpd.textContent = fmtBps(bps);
    // The number is what arrived; the colour is headroom for the preferred
    // quality. Effective throughput cannot show headroom: the player (and SABR
    // rate limiting) stops fetching at a few seconds of read-ahead, which caps
    // it near the current stream bitrate. Judge capacity by the link estimate.
    hudSpd.style.color = speedColor(link ?? bps, need?.bps);
    hudSpd.dataset.tip = [link && `${settings._hud?.link || HUD_FALLBACK.link} ${fmtBps(link)}`, need?.label].filter(Boolean).join(" · ");
    hudDelay.hidden = !live;
    if (live) {
      const ytLatency = getYtLiveLatencySec(stats);
      // Prefer YouTube's live latency at the live head; when rewound in DVR
      // (isAtLiveHead === false) YouTube drops live_latency_secs to 0 or lags,
      // so fall back to the DVR distance behind the live head (`room`).
      let delaySec = null;
      if (ytLatency !== null && prog?.isAtLiveHead !== false && (room === null || ytLatency >= room - 2)) {
        delaySec = ytLatency;
      } else if (room !== null) {
        delaySec = room;
      } else if (ytLatency !== null) {
        delaySec = ytLatency;
      }
      const delay = delaySec !== null ? `${delaySec.toFixed(1)}s` : "--";
      hudDelay.textContent = `${settings._hud?.liveDelay || HUD_FALLBACK.liveDelay} ≈ ${delay}`;
      hudDelay.dataset.tip = settings._hud?.liveDelayHint || HUD_FALLBACK.liveDelayHint;
    }
    if (hudTipFor) {
      if (hudTipFor.hidden) hideHudTip(); else showHudTip(hudTipFor);
    }
  }

  // ─── Single-video & playlist loop button (embedded in the control bar) ─────
  const SVG_NS = "http://www.w3.org/2000/svg";
  const LOOP_ONE_PATH =
    "M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4zm-4-2V9h-1l-2 1v1h1.5v4H13z";
  const LOOP_ALL_PATH =
    "M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z";
  let loopBtn = null;
  let loopIconPath = null;
  let loopStyleInstalled = false;
  let loopMode = "off"; // "off" | "one" | "all"
  let loopVideoId = null;
  let loopPlaylistId = null;
  let loopPausedByAd = false;
  let loopVideoEl = null;

  function installLoopStyle() {
    if (loopStyleInstalled) return;
    loopStyleInstalled = true;
    const style = document.createElement("style");
    style.id = "yte-loop-style";
    style.textContent = [
      ".yte-loop-btn{display:inline-flex;align-items:center;justify-content:center;vertical-align:top;color:rgba(255,255,255,.85);transition:color .15s ease;}",
      ".yte-loop-btn:hover,.yte-loop-btn:focus-visible{color:#fff;}",
      ".yte-loop-btn[aria-pressed='true']{color:#ff4e45;}",
      ".yte-loop-btn[aria-pressed='true']:hover,.yte-loop-btn[aria-pressed='true']:focus-visible{color:#ff6b63;}",
      ".yte-loop-btn svg{width:22px;height:22px;pointer-events:none;flex:none;}",
    ].join("");
    document.documentElement.appendChild(style);
  }

  function createLoopIcon() {
    if (typeof document.createElementNS !== "function") return null;
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("fill", "currentColor");
    path.setAttribute("d", LOOP_ONE_PATH);
    svg.appendChild(path);
    loopIconPath = path;
    return svg;
  }

  function isShortsPage() {
    return typeof location !== "undefined" && /^\/shorts\b/.test(location.pathname || "");
  }

  function getPlaylistId(player) {
    try {
      const id = player?.getPlaylistId?.();
      if (id) return String(id);
    } catch { /* player not ready */ }
    if (typeof location !== "undefined" && location.search) {
      const list = new URLSearchParams(location.search).get("list");
      if (list) return list;
    }
    return null;
  }

  function ensureLoopButton() {
    if (!settings.loopButton || isShortsPage()) return false;
    const rightControls = document.querySelector(".ytp-right-controls");
    if (!rightControls) return false;
    if (loopBtn && loopBtn.isConnected) return true;

    installLoopStyle();
    loopBtn = document.createElement("button");
    loopBtn.type = "button";
    loopBtn.className = "ytp-button yte-loop-btn";
    loopBtn.setAttribute?.("aria-pressed", "false");
    loopIconPath = null;
    const icon = createLoopIcon();
    if (icon) loopBtn.appendChild(icon);
    loopBtn.addEventListener("click", (e) => {
      e.stopPropagation?.();
      toggleLoop();
    });
    loopBtn.addEventListener("mouseenter", () => showHudTip(loopBtn));
    loopBtn.addEventListener("mouseleave", hideHudTip);
    loopBtn.addEventListener("focus", () => showHudTip(loopBtn));
    loopBtn.addEventListener("blur", hideHudTip);

    // Place right after the HUD readout (if present), before YouTube's own buttons.
    const anchor = hudEl && hudEl.parentNode === rightControls ? hudEl.nextSibling : rightControls.firstChild;
    rightControls.insertBefore(loopBtn, anchor || null);
    updateLoopButtonUi();
    return true;
  }

  function removeLoopButton() {
    if (hudTipFor === loopBtn) hideHudTip();
    if (loopBtn) { loopBtn.remove(); loopBtn = null; loopIconPath = null; }
    resetLoop();
  }

  function resetLoop() {
    const player = getPlayer();
    const video = getVideo(player);
    if (loopMode === "one" && video) video.loop = false;
    if (loopMode === "all") player?.setLoop?.(false);
    loopMode = "off";
    loopVideoId = null;
    loopPlaylistId = null;
    loopPausedByAd = false;
    loopVideoEl = null;
    updateLoopButtonUi();
  }

  function effectiveLoopMode(player, video) {
    if (loopMode !== "off") return loopMode;
    const ad = Boolean(player?.classList?.contains("ad-showing"));
    const live = video ? isLive(player, video) : false;
    if (!ad && !live && Boolean(video?.loop)) return "one";
    return "off";
  }

  function updateLoopButtonUi() {
    if (!loopBtn) return;
    const player = getPlayer();
    const video = getVideo(player);
    const mode = effectiveLoopMode(player, video);
    const L = settings._hud || HUD_FALLBACK;
    const label =
      mode === "one" ? (L.loopOn || HUD_FALLBACK.loopOn) :
      mode === "all" ? (L.loopPlaylist || HUD_FALLBACK.loopPlaylist) :
      (L.loopOff || HUD_FALLBACK.loopOff);
    loopBtn.setAttribute?.("aria-pressed", mode !== "off" ? "true" : "false");
    loopBtn.setAttribute?.("aria-label", label);
    loopBtn.dataset.loopMode = mode;
    loopBtn.dataset.tip = label;
    loopIconPath?.setAttribute?.("d", mode === "all" ? LOOP_ALL_PATH : LOOP_ONE_PATH);
    if (hudTipFor === loopBtn) showHudTip(loopBtn);
  }

  function toggleLoop() {
    const player = getPlayer();
    const video = getVideo(player);
    if (!video || isLive(player, video)) return;
    const ad = Boolean(player?.classList?.contains("ad-showing"));
    const playlistId = getPlaylistId(player);
    const cur = effectiveLoopMode(player, video);
    // Single video: off <-> one. Playlist: off -> one -> all -> off.
    const next = cur === "off" ? "one" : (cur === "one" && playlistId ? "all" : "off");

    loopMode = next;
    loopVideoEl = video;
    if (next === "one") {
      loopVideoId = ad ? null : (player?.getVideoData?.()?.video_id ?? null);
      loopPlaylistId = null;
      player?.setLoop?.(false);
      if (ad) {
        loopPausedByAd = true;
      } else {
        loopPausedByAd = false;
        video.loop = true;
      }
    } else if (next === "all") {
      loopVideoId = null;
      loopPlaylistId = playlistId;
      loopPausedByAd = false;
      video.loop = false;
      player?.setLoop?.(true);
    } else {
      loopVideoId = null;
      loopPlaylistId = null;
      loopPausedByAd = false;
      video.loop = false;
      player?.setLoop?.(false);
    }
    updateLoopButtonUi();
  }

  function syncLoop() {
    if (!settings.loopButton || isShortsPage()) {
      if (loopBtn || loopMode !== "off") removeLoopButton();
      return;
    }
    const player = getPlayer();
    const video = getVideo(player);
    const ad = Boolean(player?.classList?.contains("ad-showing"));
    const videoId = ad ? null : (player?.getVideoData?.()?.video_id ?? null);
    const playlistId = getPlaylistId(player);

    if (loopMode === "one" && videoId) {
      if (loopVideoId && videoId !== loopVideoId) resetLoop();
      else if (!loopVideoId) loopVideoId = videoId;
    } else if (loopMode === "all") {
      if (!playlistId || (loopPlaylistId && playlistId !== loopPlaylistId)) {
        resetLoop();
      }
    }
    if (!ensureLoopButton()) return;
    if (!video || isLive(player, video)) {
      if (loopMode !== "off") resetLoop();
      loopBtn.hidden = true;
      loopBtn.style.display = "none";
      if (hudTipFor === loopBtn) hideHudTip();
      return;
    }
    loopBtn.hidden = false;
    loopBtn.style.display = "inline-flex";

    if (loopMode === "one") {
      if (ad) {
        if (video.loop) video.loop = false;
        loopPausedByAd = true;
      } else {
        // Keep video.loop asserted across ad transitions, quality reloads, or
        // player resets while single-video loop is active.
        if (!video.loop) video.loop = true;
        loopPausedByAd = false;
        loopVideoEl = video;
      }
    } else if (loopMode === "all") {
      if (video.loop) video.loop = false;
      if (loopVideoEl !== video) {
        player?.setLoop?.(true);
        loopVideoEl = video;
      }
    }
    updateLoopButtonUi();
  }

  function scheduleLoopButton() {
    if (!settings.loopButton || isShortsPage()) { removeLoopButton(); return; }
    syncLoop();
    waitForPlayer().then(syncLoop);
  }

  function wrapPlaylistToStart(player) {
    const list = player?.getPlaylist?.();
    const idx = player?.getPlaylistIndex?.();
    if (Array.isArray(list) && list.length > 0) {
      if (idx === list.length - 1) player.playVideoAt?.(0);
      return;
    }
    // Desktop Polymer watch pages often manage the playlist outside movie_player.
    const items = document.querySelectorAll?.("ytd-playlist-panel-renderer ytd-playlist-panel-video-renderer");
    if (!items?.length) return;
    const last = items[items.length - 1];
    if (last?.hasAttribute?.("selected")) {
      items[0]?.querySelector?.("a#wc-endpoint")?.click?.();
    }
  }

  // Safety net: restart single-video loop if YouTube cleared video.loop right
  // before end, or wrap playlist loop back to item 0 at the end of the list.
  document.addEventListener("ended", (event) => {
    if (loopMode === "off") return;
    const player = getPlayer();
    const video = getVideo(player);
    if (!video || event.target !== video) return;
    if (player?.classList?.contains("ad-showing") || isLive(player, video)) return;
    if (loopMode === "one") {
      video.loop = true;
      if (typeof player?.seekTo === "function") {
        player.seekTo(0, true);
        player.playVideo?.();
      } else {
        video.currentTime = 0;
        video.play?.().catch?.(() => {});
      }
    } else if (loopMode === "all") {
      wrapPlaylistToStart(player);
    }
  }, true);

  // ─── Autoplay toggle ───────────────────────────────────────────────────────
  // Mirror YouTube's native "autoplay next video" toggle to the user's setting.
  function scheduleAutoplayBlock() {
    waitForAutonavToggle().then((btn) => {
      if (!btn) return;
      const isOn = btn.getAttribute("aria-checked") === "true";
      // Click only when the current state doesn't match the desired one.
      if (isOn !== settings.autoplay) btn.click();
    });
  }

  function waitForAutonavToggle() {
    return new Promise((resolve) => {
      const sel = ".ytp-autonav-toggle-button";
      const existing = document.querySelector(sel);
      if (existing) return resolve(existing);
      const observer = new MutationObserver(() => {
        const el = document.querySelector(sel);
        if (el) { observer.disconnect(); resolve(el); }
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      // Don't wait forever — the toggle only exists on watch pages.
      setTimeout(() => { observer.disconnect(); resolve(null); }, 10000);
    });
  }


  // ─── Hide "Continue Watching" miniplayer popup ─────────────────────────────
  function applyContinueWatchingStyle() {
    let style = document.getElementById("yte-cwp-style");
    if (settings.hideContinueWatching) {
      if (!style) {
        style = document.createElement("style");
        style.id = "yte-cwp-style";
        document.documentElement.appendChild(style);
      }
      style.textContent = `ytd-miniplayer { display: none !important; }`;
    } else if (style) {
      style.remove();
    }
  }

  // ─── Pause bridge ──────────────────────────────────────────────────────────
  // The isolated content script asks us to pause. Pausing the raw <video>
  // desyncs YouTube's state machine (player stuck UNSTARTED, loader never
  // restarts), so prefer the player API and fall back only if it isn't ready.
  window.addEventListener("yte:pause-video", () => {
    const player = getPlayer();
    if (player?.pauseVideo) {
      player.pauseVideo();
    } else {
      document.querySelector("video")?.pause();
    }
  });

  // Resume after a stale PAUSE was honored by mistake (generation race).
  window.addEventListener("yte:play-video", () => {
    const player = getPlayer();
    if (player?.playVideo) {
      player.playVideo();
    } else {
      document.querySelector("video")?.play().catch(() => {});
    }
  });

  // ─── Stall watchdog ────────────────────────────────────────────────────────
  // Resuming a long-paused tab must re-establish media connections; behind a
  // proxy that drops idle connections the fetch can hang forever (spinner,
  // empty buffer). When playback is genuinely stuck — no media bytes arriving
  // AND no buffer growth — relax the quality pin so ABR can step down, and
  // re-seek in place to abort dead requests and re-fetch.
  //
  // Slow-but-alive connections must NOT trigger a rescue: on a throttled link
  // chunks arrive seconds apart, so buffered.end() can stand still for a while
  // even though data is flowing. The byte-arrival log is the ground truth —
  // recent bytes mean the connection is healthy, no matter how slowly.
  //
  // Independent of the rescue, YouTube's own error handling can reload the
  // stream at an earlier position while it is starved, and then play on from
  // there. So a rewind guard is armed as soon as playback starves: until
  // playback has been healthy for GUARD_GRACE_MS, any backward jump that the
  // user did not ask for is seeked back to the last good position.
  const STALL_MS = 8000;
  const GUARD_GRACE_MS = 10000;
  const USER_GESTURE_MS = 1500;
  const REWIND_TOLERANCE = 2;
  let qualityRelaxed = false;
  let stallSince = 0;
  let lastBufferedEnd = -1;
  let lastDataAt = 0; // performance.now() of the last videoplayback bytes seen
  let rescuedAt = 0;
  let recovery = null;
  let lastPosition = null;
  let lastUserGesture = 0;
  let navigating = false;

  function cancelRecovery() {
    recovery = null;
    stallSince = 0;
    lastBufferedEnd = -1;
  }

  // User input takes precedence over a pending automatic seek.
  for (const event of ["pointerdown", "keydown"]) {
    document.addEventListener(event, () => {
      lastUserGesture = performance.now();
      cancelRecovery();
    }, true);
  }
  // Scrubbing the progress bar can last longer than the gesture window; the
  // seek fires on release.
  document.addEventListener("pointerup", () => { lastUserGesture = performance.now(); }, true);

  // A user seek is the new good position, even if it lands earlier and takes
  // long to complete on a slow link. Record it now: the watchdog does not
  // update the checkpoint while the element is seeking.
  document.addEventListener("seeking", (event) => {
    const player = getPlayer();
    const video = getVideo(player);
    if (!video || event.target !== video) return;
    if (performance.now() - lastUserGesture >= USER_GESTURE_MS) return;
    cancelRecovery();
    if (Number.isFinite(video.currentTime)) {
      lastPosition = { player, videoId: player.getVideoData?.()?.video_id, time: video.currentTime };
    }
  }, true);

  // A looping video legitimately jumps from its end back to the start.
  function loopWrapped(video, curTime) {
    return video.loop && lastPosition && Number.isFinite(video.duration) &&
      lastPosition.time >= video.duration - 3 && curTime < 3;
  }

  setInterval(() => {
    syncLoop();
    const player = getPlayer();
    const video = getVideo(player);
    if (navigating || !player) {
      cancelRecovery();
      lastPosition = null;
      return;
    }
    const now = performance.now();
    if (!video) {
      stallSince = 0;
      if (recovery && now >= recovery.until) cancelRecovery();
      return;
    }
    if (player.classList.contains("ad-showing")) {
      cancelRecovery();
      stallSince = 0;
      return;
    }
    const videoId = player.getVideoData?.()?.video_id;
    if (lastPosition && (lastPosition.player !== player || (videoId && lastPosition.videoId !== videoId))) {
      cancelRecovery();
      lastPosition = null;
    }
    if (video.paused || video.ended) {
      cancelRecovery();
      return;
    }

    const curTime = Number.isFinite(video.currentTime) ? video.currentTime : null;
    if (curTime !== null && loopWrapped(video, curTime)) {
      cancelRecovery();
      lastPosition = { player, videoId, time: curTime };
    }

    // Reacquire the element on each tick: quality changes can replace it.
    if (recovery && (recovery.player !== player || (videoId && recovery.videoId !== videoId))) {
      recovery = null;
    }
    const isUserSeek = now - lastUserGesture < USER_GESTURE_MS;
    if (curTime !== null && video.readyState >= 1 && !video.seeking) {
      // Do not overwrite a valid checkpoint if playback dropped backwards
      // without user interaction (e.g. pipeline reset / buffer crash to 0).
      if (!lastPosition || isUserSeek || curTime >= lastPosition.time - REWIND_TOLERANCE) {
        lastPosition = { player, videoId, time: curTime };
        if (recovery && (isUserSeek || curTime > recovery.time)) recovery.time = curTime;
      }
    }

    const starving = video.readyState < 3 || video.seeking;
    if (!recovery && video.readyState < 3) {
      const time = lastPosition?.time ?? curTime;
      if (time !== null) {
        recovery = { player, videoId, time, live: isLive(player, video), until: 0 };
      }
    }
    if (recovery) {
      // The media source can reset again after the stream recovers, so keep
      // guarding until playback has been healthy for the grace period.
      if (starving) recovery.until = now + GUARD_GRACE_MS;
      if (now >= recovery.until) {
        recovery = null;
      } else {
        // Seeking does not block this: a stuck rewind seek must be replaced.
        // Our own seek sets currentTime to the target, so it never re-fires.
        const target = recoveryTime(player, video, recovery.time, recovery.live);
        if (target !== null && curTime !== null && curTime < target - REWIND_TOLERANCE) {
          player.seekTo?.(target, true);
          return;
        }
      }
    }
    if (video.seeking) { stallSince = 0; return; }

    if (video.readyState >= 3) {
      stallSince = 0;
      lastBufferedEnd = -1;
      return;
    }

    // Data is still arriving (even slowly) → not a stall, leave the buffer
    // alone and let YouTube's own ABR deal with the slow connection.
    if (now - lastDataAt < STALL_MS) {
      stallSince = 0;
      return;
    }

    // Playing-intent but not enough data. Stall only counts while the buffer
    // makes no progress either.
    let bufferedEnd = -1;
    try {
      for (let i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= video.currentTime + 0.1) {
          bufferedEnd = Math.max(bufferedEnd, video.buffered.end(i));
        }
      }
    } catch { /* mid-seek */ }

    if (bufferedEnd > lastBufferedEnd) {
      lastBufferedEnd = bufferedEnd;
      stallSince = 0;
      return;
    }

    if (!stallSince) { stallSince = now; return; }
    if (now - stallSince < STALL_MS) return;
    if (now - rescuedAt < STALL_MS * 2) return; // one rescue per window

    // Capture the resume position before changing quality. YouTube may rebuild
    // the media source synchronously inside applyQuality(), during which the
    // raw video's currentTime can briefly fall back to 0. If currentTime has
    // already dropped to 0 or fallen backward without user interaction, use the
    // last valid checkpoint so recovery never turns into seekTo(0).
    let resumeTime = video.currentTime;
    if (lastPosition && (!videoId || lastPosition.videoId === videoId) && Number.isFinite(lastPosition.time)) {
      if (!Number.isFinite(resumeTime) || video.readyState === 0 || resumeTime < lastPosition.time - 2) {
        resumeTime = lastPosition.time;
      }
    }
    if (!Number.isFinite(resumeTime) || resumeTime < 0) return;
    const live = isLive(player, video);
    const target = recoveryTime(player, video, resumeTime, live);
    if (target === null || typeof player.seekTo !== "function") return;

    rescuedAt = now;
    recovery = { player, videoId, time: resumeTime, live, until: now + GUARD_GRACE_MS };
    stallSince = 0;
    lastBufferedEnd = -1; // the rescue clears the buffer — track it afresh
    if (!qualityRelaxed && settings.autoQualityFallback) {
      qualityRelaxed = true;
      applyQuality(player, true);
    }
    // Re-seek to the same spot: aborts hung media requests and restarts them.
    player.seekTo(target, true);
  }, 1000);

  // ─── SPA navigation ────────────────────────────────────────────────────────
  document.addEventListener("yt-navigate-start", () => {
    navigating = true;
    cancelRecovery();
    if (loopMode === "one") resetLoop();
    lastPosition = null;
  });
  document.addEventListener("yt-navigate-finish", () => {
    navigating = false;
    cancelRecovery();
    if (loopMode === "one") {
      resetLoop();
    } else if (loopMode === "all") {
      const player = getPlayer();
      const pid = getPlaylistId(player);
      if (!pid || pid !== loopPlaylistId) {
        resetLoop();
      } else {
        loopVideoEl = null; // re-assert player.setLoop(true) on next sync
      }
    }
    lastPosition = null;
    rescuedAt = 0;
    lastDataAt = 0;
    qualityRelaxed = false; // fresh video → try the preferred pin again
    stallSince = 0;
    lastBufferedEnd = -1;
    scheduleQuality();
    scheduleTheater();
    scheduleHud();
    scheduleLoopButton();
    scheduleAutoplayBlock();
  });

  // Always-on (idempotent): the stall watchdog needs the byte-arrival log to
  // tell a slow connection from a dead one, independent of the HUD setting.
  startSpeedObserver();

  // All state above is now initialized — safe to ask the isolated script for the
  // current settings (it replies synchronously via a "yte:settings" event, which
  // would hit the temporal dead zone if dispatched before the declarations).
  window.dispatchEvent(new CustomEvent("yte:request-settings"));
})();
