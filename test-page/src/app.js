import { RearCamera } from './camera.js';
import { LocalRecognizer, CATEGORY_META } from './recognizer.js';
import { ScPlayer } from './sc-player.js';

const STORAGE_KEY = 'sc_test_settings_v1';
const UPLOAD_TIMEOUT_MS = 10000;
// 中継（Cloudflare Worker）の URL。秘密情報ではないためコードに置ける。
// トークンは Worker 側のシークレットで注入されるので、クライアントは
// この URL へ送るだけでよい。保存済み設定や URL ハッシュ指定が優先される。
const DEFAULT_ENDPOINT = 'https://camera-embed-relay.dakutakutakuto.workers.dev';

const els = {
  cameraVideo: document.getElementById('cameraVideo'),
  photoCanvas: document.getElementById('photoCanvas'),
  colorOverlay: document.getElementById('colorOverlay'),
  scCanvas: document.getElementById('scCanvas'),
  scVideo: document.getElementById('scVideo'),
  statusBadge: document.getElementById('statusBadge'),
  shutterBtn: document.getElementById('shutterBtn'),
  retakeBtn: document.getElementById('retakeBtn')
};

const camera = new RearCamera(els.cameraVideo);
const recognizer = new LocalRecognizer();
const scPlayer = new ScPlayer(els.scCanvas, els.scVideo);

let modelAvailable = false;
let hasCapturedPhoto = false;
let lastShotMeta = null;
let shotSeq = 0;
let currentSettings = { endpoint: DEFAULT_ENDPOINT, token: '', deviceLabel: '' };

function setBadge(text) {
  els.statusBadge.textContent = text;
}

function generateUuid() {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') {
    return window.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function loadSettings() {
  let settings = { endpoint: DEFAULT_ENDPOINT, token: '', deviceLabel: '' };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      settings = {
        endpoint: String(parsed.endpoint || ''),
        token: String(parsed.token || ''),
        deviceLabel: String(parsed.deviceLabel || '')
      };
    }
  } catch (_) {}

  if (window.location.hash && window.location.hash.length > 1) {
    const params = new URLSearchParams(window.location.hash.slice(1));
    const ep = params.get('endpoint');
    const tk = params.get('token');
    const lb = params.get('label');
    if (ep || tk || lb) {
      if (ep) settings.endpoint = ep.trim();
      if (tk) settings.token = tk.trim();
      if (lb) settings.deviceLabel = lb.trim().slice(0, 64);
      saveSettingsToStorage(settings);
      try {
        history.replaceState(null, '', window.location.pathname + window.location.search);
      } catch (_) {}
    }
  }

  currentSettings = settings;
  return settings;
}

function saveSettingsToStorage(settings) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch (_) {}
}

function getCurrentSettings() {
  return currentSettings;
}

function showResult(recognition, onDanceStart) {
  const meta = CATEGORY_META[recognition.category] || CATEGORY_META.unknown;
  els.colorOverlay.style.backgroundColor = meta.bgColor;
  els.colorOverlay.classList.remove('hidden');

  scPlayer.play(meta.id, onDanceStart);
}

async function resetToCameraView() {
  shotSeq++;
  hasCapturedPhoto = false;
  lastShotMeta = null;
  scPlayer.stop();
  if (window.MonitorCapture) window.MonitorCapture.stop();
  els.photoCanvas.classList.add('hidden');
  els.colorOverlay.classList.add('hidden');
  els.cameraVideo.classList.remove('hidden');
  els.retakeBtn.classList.add('hidden');
  els.shutterBtn.disabled = true;
  try {
    await camera.start();
    els.shutterBtn.disabled = false;
    setBadge('認識準備完了');
  } catch (err) {
    setBadge('カメラ起動失敗');
  }
}

async function uploadTestResult(shotMeta, recognition) {
  const settings = getCurrentSettings();
  // トークンは任意: 中継（Cloudflare Worker）経由では endpoint だけ設定し、
  // トークンは中継側で付与される。直接 Apps Script へ送る場合は従来どおり
  // トークン入力が必要（受付が AUTH_FAILED を返す）。
  if (!settings.endpoint) {
    return;
  }
  if (!/^https:\/\//i.test(settings.endpoint)) {
    return;
  }

  const dataUrl = els.photoCanvas.toDataURL('image/jpeg', 0.8);
  const commaIdx = dataUrl.indexOf(',');
  const base64 = commaIdx !== -1 ? dataUrl.slice(commaIdx + 1) : dataUrl;

  const payload = {
    token: settings.token,
    kind: 'test_result',
    idempotency_key: generateUuid(),
    captured_at: shotMeta.capturedAt,
    width: shotMeta.width,
    height: shotMeta.height,
    device_label: settings.deviceLabel,
    image_base64: base64,
    recognition: recognition
  };

  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);

  try {
    const res = await fetch(settings.endpoint, {
      method: 'POST',
      mode: 'cors',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}

    if (!json || json.ok !== true) {
      console.warn('保存失敗', json && json.code ? json.code : 'HTTP ' + res.status);
    }
  } catch (err) {
    console.warn('保存失敗: 通信エラーまたはタイムアウト');
  } finally {
    clearTimeout(tid);
  }
}

function handleShutter() {
  try {
    const dim = camera.captureToCanvas(els.photoCanvas, 1024);
    lastShotMeta = {
      width: dim.width,
      height: dim.height,
      capturedAt: new Date().toISOString()
    };
    hasCapturedPhoto = true;

    els.cameraVideo.classList.add('hidden');
    els.photoCanvas.classList.remove('hidden');
    els.retakeBtn.classList.remove('hidden');
    els.shutterBtn.disabled = true;

    // 外カメを止めてから内カメを起動する (同時起動を避ける)。
    // 内カメは結果表示中 (踊っている間) だけ動く。
    camera.stop();
    if (window.MonitorCapture) window.MonitorCapture.start();

    if (modelAvailable) {
      const myShot = ++shotSeq;
      setBadge('少々お待ちください');
      const recognition = recognizer.detect(els.photoCanvas);
      showResult(recognition, () => {
        if (myShot === shotSeq) {
          setBadge('判定: ' + recognition.label_ja + '（検出数 ' + recognition.raw_detections.length + '）');
        }
      });
      uploadTestResult(lastShotMeta, recognition);
    }
  } catch (err) {
    console.warn('撮影エラー', err);
  }
}

async function bootstrap() {
  loadSettings();

  els.shutterBtn.addEventListener('click', handleShutter);
  els.retakeBtn.addEventListener('click', resetToCameraView);

  window.addEventListener('pagehide', () => {
    scPlayer.stop();
    camera.stop();
    if (window.MonitorCapture) window.MonitorCapture.stop();
  });

  await scPlayer.init();
  scPlayer.setOpacity(0.75);

  try {
    await camera.start();
  } catch (err) {
    setBadge('カメラ起動失敗');
    return;
  }

  try {
    setBadge('検出モデル読込中...');
    await recognizer.init();
    modelAvailable = true;
    els.shutterBtn.disabled = false;
    setBadge('認識準備完了');
  } catch (err) {
    modelAvailable = false;
    setBadge('モデル読込失敗');
  }
}

bootstrap();

