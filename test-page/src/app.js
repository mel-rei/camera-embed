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
  resultLabel: document.getElementById('resultLabel'),
  statusBadge: document.getElementById('statusBadge'),
  shutterBtn: document.getElementById('shutterBtn'),
  retakeBtn: document.getElementById('retakeBtn'),
  opacityRange: document.getElementById('opacityRange'),
  opacityValue: document.getElementById('opacityValue'),
  manualFallback: document.getElementById('manualFallback'),
  endpointInput: document.getElementById('endpointInput'),
  tokenInput: document.getElementById('tokenInput'),
  deviceLabelInput: document.getElementById('deviceLabelInput'),
  saveSettingsBtn: document.getElementById('saveSettingsBtn'),
  saveNotice: document.getElementById('saveNotice'),
  logLine: document.getElementById('logLine')
};

const camera = new RearCamera(els.cameraVideo);
const recognizer = new LocalRecognizer();
const scPlayer = new ScPlayer(els.scCanvas, els.scVideo);

let modelAvailable = false;
let hasCapturedPhoto = false;
let lastShotMeta = null;

function setLog(text) {
  els.logLine.textContent = text;
}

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

  els.endpointInput.value = settings.endpoint;
  els.tokenInput.value = settings.token;
  els.deviceLabelInput.value = settings.deviceLabel;
  return settings;
}

function saveSettingsToStorage(settings) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch (_) {}
}

function getCurrentSettings() {
  return {
    endpoint: els.endpointInput.value.trim(),
    token: els.tokenInput.value.trim(),
    deviceLabel: els.deviceLabelInput.value.trim().slice(0, 64)
  };
}

function showResult(recognition) {
  const meta = CATEGORY_META[recognition.category] || CATEGORY_META.unknown;
  els.colorOverlay.style.backgroundColor = meta.bgColor;
  els.colorOverlay.classList.remove('hidden');

  els.resultLabel.textContent = meta.labelJa + ' / ' + meta.labelEn;
  els.resultLabel.classList.remove('hidden');

  scPlayer.play(meta.id);
}

function resetToCameraView() {
  hasCapturedPhoto = false;
  lastShotMeta = null;
  scPlayer.stop();
  els.photoCanvas.classList.add('hidden');
  els.colorOverlay.classList.add('hidden');
  els.resultLabel.classList.add('hidden');
  els.cameraVideo.classList.remove('hidden');
  els.retakeBtn.classList.add('hidden');
  els.shutterBtn.disabled = false;
  setBadge(modelAvailable ? '認識準備完了' : '手動モード待機中');
}

async function uploadTestResult(shotMeta, recognition) {
  const settings = getCurrentSettings();
  // トークンは任意: 中継（Cloudflare Worker）経由では endpoint だけ設定し、
  // トークンは中継側で付与される。直接 Apps Script へ送る場合は従来どおり
  // トークン入力が必要（受付が AUTH_FAILED を返す）。
  if (!settings.endpoint) {
    setLog('保存先URL未設定のため画面表示のみ実行しました');
    return;
  }
  if (!/^https:\/\//i.test(settings.endpoint)) {
    setLog('保存先URLはHTTPSである必要があります');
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
  setLog('Driveへ保存中...');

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

    if (json && json.ok === true) {
      setLog('Driveへ保存完了（分類: ' + recognition.label_ja + '）');
    } else if (json && json.code === 'AUTH_FAILED') {
      setLog('保存失敗: トークン認証エラー');
    } else {
      setLog('保存失敗: ' + (json && json.code ? json.code : 'HTTP ' + res.status));
    }
  } catch (err) {
    setLog('保存失敗: 通信エラーまたはタイムアウト');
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

    if (modelAvailable) {
      const recognition = recognizer.detect(els.photoCanvas);
      setBadge('判定: ' + recognition.label_ja + '（検出数 ' + recognition.raw_detections.length + '）');
      showResult(recognition);
      uploadTestResult(lastShotMeta, recognition);
    } else {
      setBadge('手動分類ボタンを選択してください');
      setLog('撮影完了。下の分類ボタンから種類を選んでください');
    }
  } catch (err) {
    setLog('撮影エラー: ' + (err && err.message ? err.message : String(err)));
  }
}

function handleManualCategory(category) {
  if (!hasCapturedPhoto) {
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
    } catch (err) {
      setLog('先に撮影できる状態にしてください');
      return;
    }
  }

  const meta = CATEGORY_META[category] || CATEGORY_META.unknown;
  const recognition = {
    category: meta.id,
    label_ja: meta.labelJa,
    label_en: meta.labelEn,
    confidence: 1.0,
    model_name: 'manual-fallback',
    selection_mode: 'manual',
    raw_detections: []
  };

  setBadge('手動選択: ' + meta.labelJa);
  showResult(recognition);
  uploadTestResult(lastShotMeta, recognition);
}

async function bootstrap() {
  loadSettings();

  els.opacityRange.addEventListener('input', () => {
    const val = Number(els.opacityRange.value) || 0;
    els.opacityValue.textContent = val + '%';
    scPlayer.setOpacity(val / 100);
  });

  els.saveSettingsBtn.addEventListener('click', () => {
    const s = getCurrentSettings();
    saveSettingsToStorage(s);
    els.saveNotice.textContent = '保存しました';
    setTimeout(() => { els.saveNotice.textContent = ''; }, 2000);
  });

  els.shutterBtn.addEventListener('click', handleShutter);
  els.retakeBtn.addEventListener('click', resetToCameraView);

  const manualButtons = els.manualFallback.querySelectorAll('button[data-category]');
  for (const btn of manualButtons) {
    btn.addEventListener('click', () => {
      handleManualCategory(btn.getAttribute('data-category'));
    });
  }

  window.addEventListener('pagehide', () => {
    scPlayer.stop();
    camera.stop();
  });

  await scPlayer.init();

  try {
    await camera.start();
    els.shutterBtn.disabled = false;
  } catch (err) {
    setBadge('カメラ起動失敗');
    setLog(err && err.message ? err.message : 'カメラを起動できませんでした');
    return;
  }

  try {
    setBadge('検出モデル読込中...');
    await recognizer.init();
    modelAvailable = true;
    setBadge('認識準備完了');
    setLog('撮影ボタンを押すと外カメで撮影・認識します');
  } catch (err) {
    modelAvailable = false;
    els.manualFallback.classList.remove('hidden');
    setBadge('手動モード（モデル読込失敗）');
    setLog('モデル読込失敗のため手動分類モードへ切り替えました');
  }
}

bootstrap();

