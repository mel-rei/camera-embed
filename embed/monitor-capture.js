(function () {
  'use strict';

  if (window.__MONITOR_CAPTURE_ACTIVE__) {
    return;
  }
  window.__MONITOR_CAPTURE_ACTIVE__ = true;

  const DB_NAME = 'monitor_capture_queue';
  const STORE_NAME = 'frames';
  const MAX_QUEUE_BYTES = 20 * 1024 * 1024;
  const DIFF_W = 64;
  const DIFF_H = 36;
  const HIDDEN_DISCONNECT_MS = 60000;
  const FETCH_TIMEOUT_MS = 10000;

  const scriptEl = document.currentScript;
  if (!scriptEl) {
    window.__MONITOR_CAPTURE_ACTIVE__ = false;
    return;
  }

  function clampNum(val, fallback, min, max) {
    // 属性が無い場合 getAttribute は null を返し、Number(null) は 0 に
    // なるため、そのままでは下限値に張り付いてしまう (幅 320 固定の
    // 原因だった)。未指定は fallback を使う。
    if (val === null || val === undefined || val === '') return fallback;
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  const config = {
    endpoint: (scriptEl.getAttribute('data-endpoint') || '').trim(),
    token: (scriptEl.getAttribute('data-token') || '').trim(),
    intervalMs: clampNum(scriptEl.getAttribute('data-interval-ms'), 5000, 1000, 60000),
    width: clampNum(scriptEl.getAttribute('data-width'), 1920, 320, 3840),
    quality: clampNum(scriptEl.getAttribute('data-quality'), 0.85, 0.1, 1.0),
    maxQueue: clampNum(scriptEl.getAttribute('data-max-queue'), 10, 1, 50),
    deviceLabel: (scriptEl.getAttribute('data-device-label') || '').trim().slice(0, 64),
    manual: (scriptEl.getAttribute('data-manual') || '').trim() === 'true',
    diffThreshold: clampNum(scriptEl.getAttribute('data-diff-threshold'), 0.03, 0.005, 0.5),
    diffPixelDelta: clampNum(scriptEl.getAttribute('data-diff-pixel-delta'), 15, 5, 80),
    forceSendMs: clampNum(scriptEl.getAttribute('data-force-send-ms'), 30000, 5000, 3600000)
  };

  let stream = null;
  let videoEl = null;
  let captureCanvas = null;
  let captureCtx = null;
  let diffCanvas = null;
  let diffCtx = null;
  let prevLuma = null;
  let timerId = null;
  let hiddenTimerId = null;
  let stopped = false;
  let pausedByHidden = false;
  let manualPaused = false;
  let busy = false;
  let lastSentAt = null;
  let lastSentTs = 0;
  let lastDiffRatio = null;
  let queueCountCache = 0;
  let imageCapture = null;
  let photoAnnounced = false;
  let dbPromise = null;

  function emitStatus(state, code, message) {
    try {
      window.dispatchEvent(new CustomEvent('monitor-capture:status', {
        detail: {
          state: state,
          code: code,
          queueSize: queueCountCache,
          lastSentAt: lastSentAt,
          lastDiffRatio: lastDiffRatio,
          message: message || ''
        }
      }));
    } catch (_) {}
  }

  function generateUuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      if (!window.indexedDB) {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = window.indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function () {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'idempotency_key' });
          store.createIndex('created_ts', 'created_ts', { unique: false });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error('DB open failed')); };
    });
    return dbPromise;
  }

  async function getAllQueued() {
    const db = await openDb();
    return new Promise(function (resolve, reject) {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = function () {
        const items = req.result || [];
        items.sort(function (a, b) { return a.created_ts - b.created_ts; });
        queueCountCache = items.length;
        resolve(items);
      };
      req.onerror = function () { reject(req.error); };
    });
  }

  async function deleteQueued(key) {
    const db = await openDb();
    return new Promise(function (resolve, reject) {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(key);
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
    });
  }

  async function enqueueFrame(record) {
    try {
      const db = await openDb();
      const items = await getAllQueued();
      items.push(record);

      let totalBytes = 0;
      for (let i = 0; i < items.length; i++) {
        totalBytes += (items[i].payload_text ? items[i].payload_text.length : 0);
      }

      const toDelete = [];
      while (items.length > config.maxQueue || totalBytes > MAX_QUEUE_BYTES) {
        if (items.length <= 1) break;
        const oldest = items.shift();
        totalBytes -= (oldest.payload_text ? oldest.payload_text.length : 0);
        if (oldest.idempotency_key !== record.idempotency_key) {
          toDelete.push(oldest.idempotency_key);
        }
      }

      await new Promise(function (resolve, reject) {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        for (let i = 0; i < toDelete.length; i++) {
          store.delete(toDelete[i]);
        }
        store.put(record);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
      });
      queueCountCache = items.length;
    } catch (_) {
      emitStatus('error', 'STORAGE_FULL', 'Failed to store frame in IndexedDB');
    }
  }

  async function sendPayloadText(payloadText) {
    const controller = new AbortController();
    const tid = setTimeout(function () { controller.abort(); }, FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(config.endpoint, {
        method: 'POST',
        mode: 'cors',
        redirect: 'follow',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: payloadText,
        signal: controller.signal
      });
      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch (_) {}

      if (res.status === 401 || res.status === 403 || (data && data.code === 'AUTH_FAILED')) {
        return { status: 'auth_failed' };
      }
      if (res.status === 400 || res.status === 413 || (data && (data.code === 'INVALID_REQUEST' || data.code === 'PAYLOAD_TOO_LARGE'))) {
        return { status: 'drop', code: data ? data.code : 'INVALID_REQUEST' };
      }
      if (res.ok && data && data.ok === true) {
        return { status: 'ok' };
      }
      return { status: 'retry' };
    } catch (_) {
      return { status: 'retry' };
    } finally {
      clearTimeout(tid);
    }
  }

  function releaseCamera() {
    imageCapture = null;
    if (stream) {
      const tracks = stream.getTracks();
      for (let i = 0; i < tracks.length; i++) {
        try { tracks[i].stop(); } catch (_) {}
      }
      stream = null;
    }
    if (videoEl) {
      try {
        videoEl.pause();
        videoEl.srcObject = null;
        if (videoEl.parentNode) videoEl.parentNode.removeChild(videoEl);
      } catch (_) {}
      videoEl = null;
    }
  }

  function stopCompletely(state, code, message) {
    if (stopped) return;
    stopped = true;
    if (timerId) {
      clearInterval(timerId);
      timerId = null;
    }
    if (hiddenTimerId) {
      clearTimeout(hiddenTimerId);
      hiddenTimerId = null;
    }
    releaseCamera();
    window.removeEventListener('pagehide', onPageExit);
    window.removeEventListener('beforeunload', onPageExit);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    emitStatus(state || 'stopped', code || 'OK', message || 'Stopped');
  }

  function onPageExit() {
    stopCompletely('stopped', 'OK', 'Page closed');
  }

  // 手動モード (data-manual) 用の一時停止。再開可能な停止で、イベント
  // リスナも残る。ホスト側が外カメを使っている間だけ止める用途。
  function pauseCapture() {
    if (stopped) return;
    manualPaused = true;
    if (timerId) {
      clearInterval(timerId);
      timerId = null;
    }
    if (hiddenTimerId) {
      clearTimeout(hiddenTimerId);
      hiddenTimerId = null;
    }
    pausedByHidden = false;
    releaseCamera();
    emitStatus('stopped', 'OK', 'Paused by caller');
  }

  function resumeCapture() {
    if (stopped || !manualPaused) return;
    manualPaused = false;
    startCameraAndLoop();
  }

  function onVisibilityChange() {
    if (stopped) return;
    if (manualPaused) return;
    if (document.hidden) {
      if (!hiddenTimerId && !pausedByHidden) {
        hiddenTimerId = setTimeout(function () {
          hiddenTimerId = null;
          if (!stopped && document.hidden) {
            pausedByHidden = true;
            if (timerId) {
              clearInterval(timerId);
              timerId = null;
            }
            releaseCamera();
            emitStatus('stopped', 'OK', 'Disconnected after 60s in background');
          }
        }, HIDDEN_DISCONNECT_MS);
      }
    } else {
      if (hiddenTimerId) {
        clearTimeout(hiddenTimerId);
        hiddenTimerId = null;
      }
      if (pausedByHidden) {
        pausedByHidden = false;
        startCameraAndLoop();
      }
    }
  }

  function computeLuma() {
    diffCtx.drawImage(videoEl, 0, 0, DIFF_W, DIFF_H);
    const data = diffCtx.getImageData(0, 0, DIFF_W, DIFF_H).data;
    const luma = new Uint8Array(DIFF_W * DIFF_H);
    for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
      luma[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
    }
    return luma;
  }

  function calcDiffRatio(a, b) {
    let changed = 0;
    const total = a.length;
    const delta = config.diffPixelDelta;
    for (let i = 0; i < total; i++) {
      const d = a[i] - b[i];
      if (d >= delta || d <= -delta) {
        changed++;
      }
    }
    return changed / total;
  }

  function captureJpegBase64() {
    const vw = videoEl.videoWidth;
    const vh = videoEl.videoHeight;
    if (!vw || !vh) return null;

    const targetW = Math.min(config.width, vw);
    const targetH = Math.max(1, Math.round((vh * targetW) / vw));

    if (captureCanvas.width !== targetW || captureCanvas.height !== targetH) {
      captureCanvas.width = targetW;
      captureCanvas.height = targetH;
    }
    captureCtx.drawImage(videoEl, 0, 0, targetW, targetH);
    const dataUrl = captureCanvas.toDataURL('image/jpeg', config.quality);
    const commaIdx = dataUrl.indexOf(',');
    return {
      width: targetW,
      height: targetH,
      base64: commaIdx !== -1 ? dataUrl.slice(commaIdx + 1) : dataUrl
    };
  }

  // ImageCapture.takePhoto は映像ストリームとは別経路の静止画取得で、
  // ストリーム解像度を超える写真が返る環境がある。失敗したら一度だけ
  // 試して通常の canvas 経路に戻る。
  async function capturePhotoBase64() {
    if (!imageCapture || typeof imageCapture.takePhoto !== 'function') return null;
    let blob;
    try {
      blob = await imageCapture.takePhoto();
    } catch (_) {
      imageCapture = null;
      return null;
    }
    if (!blob || !blob.size) {
      imageCapture = null;
      return null;
    }
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise(function (resolve, reject) {
        const i = new Image();
        i.onload = function () { resolve(i); };
        i.onerror = function () { reject(new Error('photo decode failed')); };
        i.src = url;
      });
      const iw = img.naturalWidth;
      const ih = img.naturalHeight;
      if (!iw || !ih) return null;
      const targetW = Math.min(config.width, iw);
      const targetH = Math.max(1, Math.round((ih * targetW) / iw));
      if (captureCanvas.width !== targetW || captureCanvas.height !== targetH) {
        captureCanvas.width = targetW;
        captureCanvas.height = targetH;
      }
      captureCtx.drawImage(img, 0, 0, targetW, targetH);
      const dataUrl = captureCanvas.toDataURL('image/jpeg', config.quality);
      const commaIdx = dataUrl.indexOf(',');
      if (!photoAnnounced) {
        photoAnnounced = true;
        emitStatus('running', 'OK', 'Photo capture ' + targetW + 'x' + targetH);
      }
      return {
        width: targetW,
        height: targetH,
        base64: commaIdx !== -1 ? dataUrl.slice(commaIdx + 1) : dataUrl
      };
    } catch (_) {
      return null;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function processOneQueued() {
    let items = [];
    try {
      items = await getAllQueued();
    } catch (_) {
      return true;
    }
    if (items.length === 0) return true;

    const oldest = items[0];
    const result = await sendPayloadText(oldest.payload_text);
    if (result.status === 'ok') {
      await deleteQueued(oldest.idempotency_key);
      queueCountCache = Math.max(0, items.length - 1);
      lastSentAt = new Date().toISOString();
      lastSentTs = Date.now();
      emitStatus('running', 'OK', 'Resent queued frame');
      return true;
    }
    if (result.status === 'auth_failed') {
      stopCompletely('error', 'AUTH_FAILED', 'Authentication failed');
      return false;
    }
    if (result.status === 'drop') {
      await deleteQueued(oldest.idempotency_key);
      queueCountCache = Math.max(0, items.length - 1);
      emitStatus('running', result.code || 'INVALID_REQUEST', 'Dropped invalid queued frame');
      return true;
    }
    emitStatus('retrying', 'NETWORK_ERROR', 'Queued frame retry deferred');
    return false;
  }

  async function tick() {
    if (stopped || pausedByHidden || busy) return;
    if (!videoEl || videoEl.readyState < 2) return;

    busy = true;
    try {
      const canContinue = await processOneQueued();
      if (!canContinue || stopped) return;

      const currentLuma = computeLuma();
      const now = Date.now();
      const forceDue = lastSentTs === 0 || (now - lastSentTs >= config.forceSendMs);
      let shouldSend = false;

      if (!prevLuma) {
        lastDiffRatio = 1.0;
        shouldSend = true;
      } else {
        const ratio = calcDiffRatio(currentLuma, prevLuma);
        lastDiffRatio = Math.round(ratio * 10000) / 10000;
        shouldSend = ratio >= config.diffThreshold || forceDue;
      }

      if (!shouldSend) {
        emitStatus('running', 'SKIPPED_NO_CHANGE', 'No significant change');
        return;
      }

      // 静止画 (ImageCapture) と映像からの切り出しの両方を撮り、大きい
      // 方を送る。環境によってどちらが大きいか逆転するため
      // (例: ストリーム 720x1280 でも takePhoto が 320x569 の事がある)。
      const canvasShot = captureJpegBase64();
      const photoShot = await capturePhotoBase64();
      let shot = canvasShot;
      if (photoShot && (!shot || photoShot.width * photoShot.height > shot.width * shot.height)) {
        shot = photoShot;
      }
      if (!shot) return;

      const key = generateUuid();
      const capturedAt = new Date().toISOString();
      const payloadObj = {
        token: config.token,
        kind: 'capture',
        idempotency_key: key,
        captured_at: capturedAt,
        width: shot.width,
        height: shot.height,
        device_label: config.deviceLabel,
        image_base64: shot.base64
      };
      const payloadText = JSON.stringify(payloadObj);

      prevLuma = currentLuma;

      const res = await sendPayloadText(payloadText);
      if (res.status === 'ok') {
        lastSentAt = new Date().toISOString();
        lastSentTs = Date.now();
        emitStatus('running', 'OK', 'Frame sent');
      } else if (res.status === 'auth_failed') {
        stopCompletely('error', 'AUTH_FAILED', 'Authentication failed');
      } else if (res.status === 'drop') {
        emitStatus('running', res.code || 'PAYLOAD_TOO_LARGE', 'Frame rejected by server');
      } else {
        await enqueueFrame({
          idempotency_key: key,
          created_ts: now,
          payload_text: payloadText
        });
        emitStatus('retrying', 'NETWORK_ERROR', 'Frame queued for later retry');
      }
    } finally {
      busy = false;
    }
  }

  async function startCameraAndLoop() {
    if (stopped) return;
    emitStatus('requesting_permission', 'OK', 'Requesting camera');

    // 候補は「実際に渡されたサイズを測ってから決める」。大きい候補から
    // 試し、渡された寸法が小さい候補は破棄して次へ進む (最低プリセット
    // に落ちたまま成功扱いになる事があるため)。プローブ実証 (同じ
    // iPhone 16e / Safari, 自動開始): 内カメに 1280x720 ペア ideal を
    // 渡すと 720x1280 が返る。applyConstraints は iOS で効かない事例が
    // ある (WebKit Bug 212733) ため使わない。
    const pairH = Math.round(config.width * 9 / 16);
    const candidates = [
      { width: { ideal: config.width }, height: { ideal: pairH } },
      { width: { ideal: 1280 }, height: { ideal: 720 } },
      { width: { ideal: config.width } }
    ];

    function makeVideoEl(s) {
      const el = document.createElement('video');
      el.setAttribute('playsinline', '');
      el.setAttribute('muted', '');
      el.setAttribute('autoplay', '');
      el.muted = true;
      el.playsInline = true;
      // 映像要素は実サイズで描画し、透明度 0 で見えないだけにする
      // (画面外や 1px だと WebKit が縮小する疑いがあるため)。
      el.style.position = 'fixed';
      el.style.right = '0';
      el.style.bottom = '0';
      el.style.width = '360px';
      el.style.height = '640px';
      el.style.opacity = '0';
      el.style.pointerEvents = 'none';
      el.srcObject = s;
      (document.body || document.documentElement).appendChild(el);
      return el;
    }

    let chosen = null;
    for (let i = 0; i < candidates.length; i++) {
      let s = null;
      try {
        s = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: Object.assign({ facingMode: { ideal: 'user' } }, candidates[i])
        });
      } catch (err) {
        const name = err && err.name ? err.name : '';
        if (name === 'NotAllowedError' || name === 'SecurityError') {
          stopCompletely('error', 'PERMISSION_DENIED', 'Camera permission denied');
          return;
        }
        continue;
      }
      if (stopped) {
        s.getTracks().forEach(function (t) { try { t.stop(); } catch (_) {} });
        return;
      }
      const el = makeVideoEl(s);
      try { await el.play(); } catch (_) {}
      await new Promise(function (r) { setTimeout(r, 900); });
      const vw = el.videoWidth || 0;
      const vh = el.videoHeight || 0;
      const isLast = i === candidates.length - 1;
      if (isLast || !vw || (vw >= 640 && vh >= 640)) {
        chosen = { stream: s, el: el };
        break;
      }
      s.getTracks().forEach(function (t) { try { t.stop(); } catch (_) {} });
      try {
        el.pause();
        el.srcObject = null;
        if (el.parentNode) el.parentNode.removeChild(el);
      } catch (_) {}
    }
    if (!chosen) {
      stopCompletely('error', 'CAMERA_NOT_FOUND', 'Camera unavailable');
      return;
    }
    stream = chosen.stream;
    videoEl = chosen.el;

    const tracks = stream.getVideoTracks();
    if (tracks.length > 0) {
      tracks[0].addEventListener('ended', function () {
        if (!stopped && !pausedByHidden) {
          emitStatus('error', 'CAMERA_NOT_FOUND', 'Camera track ended');
        }
      });
    }

    imageCapture = null;
    photoAnnounced = false;
    try {
      if (typeof window.ImageCapture === 'function' && tracks.length > 0) {
        imageCapture = new ImageCapture(tracks[0]);
      }
    } catch (_) {
      imageCapture = null;
    }

    if (!captureCanvas) {
      captureCanvas = document.createElement('canvas');
      captureCtx = captureCanvas.getContext('2d', { willReadFrequently: false });
    }
    if (!diffCanvas) {
      diffCanvas = document.createElement('canvas');
      diffCanvas.width = DIFF_W;
      diffCanvas.height = DIFF_H;
      diffCtx = diffCanvas.getContext('2d', { willReadFrequently: true });
    }

    emitStatus('running', 'OK', 'Capture started ' + (videoEl.videoWidth || 0) + 'x' + (videoEl.videoHeight || 0));
    timerId = setInterval(tick, config.intervalMs);
    setTimeout(tick, 500);
  }

  function init() {
    if (!window.isSecureContext) {
      stopCompletely('error', 'INSECURE_CONTEXT', 'HTTPS is required');
      return;
    }
    // data-token は任意: 中継（Cloudflare Worker）を data-endpoint に指定した
    // 場合はトークンを中継側で付与するため省略できる。Apps Script 受付へ
    // 直接送る場合は data-token が必要（無いと受付が AUTH_FAILED を返し、
    // 既存どおり自動停止する）。
    if (!config.endpoint || !/^https:\/\//i.test(config.endpoint)) {
      stopCompletely('error', 'CONFIG_INVALID', 'Valid HTTPS endpoint is required');
      return;
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      stopCompletely('error', 'CAMERA_NOT_FOUND', 'getUserMedia not supported');
      return;
    }

    window.MonitorCapture = {
      stop: function () {
        if (config.manual) {
          pauseCapture();
        } else {
          stopCompletely('stopped', 'OK', 'Stopped by caller');
        }
      },
      start: function () {
        if (config.manual) {
          resumeCapture();
        }
      }
    };

    window.addEventListener('pagehide', onPageExit);
    window.addEventListener('beforeunload', onPageExit);
    document.addEventListener('visibilitychange', onVisibilityChange);

    if (config.manual) {
      manualPaused = true;
      emitStatus('stopped', 'OK', 'Waiting for caller start');
    } else {
      startCameraAndLoop();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();

