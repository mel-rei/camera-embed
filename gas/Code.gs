const ROOT_FOLDER_NAME = 'SC用';
const MAX_BODY_CHARS = 4000000;
const LOCK_WAIT_MS = 5000;
const DEDUPE_TTL_SEC = 600;
const DEFAULT_RETENTION_DAYS = 7;

function doPost(e) {
  try {
    if (!e || !e.postData || typeof e.postData.contents !== 'string') {
      return jsonResponse({ ok: false, code: 'INVALID_REQUEST', message: 'Empty body' });
    }

    const rawBody = e.postData.contents;
    if (rawBody.length > MAX_BODY_CHARS) {
      return jsonResponse({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Body exceeds limit' });
    }

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch (_) {
      return jsonResponse({ ok: false, code: 'INVALID_REQUEST', message: 'Invalid JSON' });
    }

    if (!verifyToken(payload.token)) {
      return jsonResponse({ ok: false, code: 'AUTH_FAILED', message: 'Unauthorized' });
    }

    const kind = payload.kind;
    if (kind !== 'capture' && kind !== 'test_result') {
      return jsonResponse({ ok: false, code: 'INVALID_REQUEST', message: 'Invalid kind' });
    }

    const idempotencyKey = sanitizeKey(payload.idempotency_key);
    const capturedAt = typeof payload.captured_at === 'string' ? payload.captured_at : new Date().toISOString();
    const imageBase64 = typeof payload.image_base64 === 'string' ? payload.image_base64 : '';

    if (!idempotencyKey || !imageBase64) {
      return jsonResponse({ ok: false, code: 'INVALID_REQUEST', message: 'Missing required fields' });
    }

    const lock = LockService.getScriptLock();
    if (!lock.tryLock(LOCK_WAIT_MS)) {
      return jsonResponse({ ok: false, code: 'SERVER_BUSY', message: 'Lock timeout' });
    }

    try {
      const cache = CacheService.getScriptCache();
      const cacheKey = 'dedupe_' + idempotencyKey;
      if (cache.get(cacheKey)) {
        return jsonResponse({ ok: true, code: 'OK', duplicate: true });
      }

      const bytes = Utilities.base64Decode(stripDataUrlPrefix(imageBase64));
      const nowDate = parseIsoOrNow(capturedAt);
      const tz = Session.getScriptTimeZone() || 'Asia/Tokyo';
      const dateFolderName = Utilities.formatDate(nowDate, tz, 'yyyy-MM-dd');
      const stamp = Utilities.formatDate(nowDate, tz, 'yyyyMMdd_HHmmss');
      const shortKey = idempotencyKey.slice(0, 8);

      const rootFolder = getOrCreateFolder(DriveApp.getRootFolder(), ROOT_FOLDER_NAME);
      const subName = kind === 'capture' ? 'captures' : 'test-results';
      const subFolder = getOrCreateFolder(rootFolder, subName);
      const dayFolder = getOrCreateFolder(subFolder, dateFolderName);

      if (kind === 'capture') {
        const label = sanitizeSegment(payload.device_label || 'device', 32);
        const fileName = stamp + '_' + label + '_' + shortKey + '.jpg';
        const blob = Utilities.newBlob(bytes, 'image/jpeg', fileName);
        dayFolder.createFile(blob);
      } else {
        const rec = payload.recognition && typeof payload.recognition === 'object' ? payload.recognition : {};
        const category = sanitizeSegment(rec.category || 'unknown', 24);
        const baseName = stamp + '_' + category + '_' + shortKey;

        const imgBlob = Utilities.newBlob(bytes, 'image/jpeg', baseName + '.jpg');
        dayFolder.createFile(imgBlob);

        const metaObj = {
          idempotency_key: idempotencyKey,
          captured_at: capturedAt,
          received_at: new Date().toISOString(),
          width: Number(payload.width) || 0,
          height: Number(payload.height) || 0,
          device_label: String(payload.device_label || ''),
          recognition: rec
        };
        const jsonBlob = Utilities.newBlob(JSON.stringify(metaObj, null, 2), 'application/json', baseName + '.json');
        dayFolder.createFile(jsonBlob);
      }

      cache.put(cacheKey, '1', DEDUPE_TTL_SEC);
      return jsonResponse({ ok: true, code: 'OK' });
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return jsonResponse({ ok: false, code: 'INTERNAL_ERROR', message: String(err && err.message ? err.message : err) });
  }
}

function cleanupOldFiles() {
  const props = PropertiesService.getScriptProperties();
  const rawDays = Number(props.getProperty('RETENTION_DAYS'));
  const retentionDays = Number.isFinite(rawDays) && rawDays >= 1 ? rawDays : DEFAULT_RETENTION_DAYS;
  const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;

  const rootIter = DriveApp.getRootFolder().getFoldersByName(ROOT_FOLDER_NAME);
  if (!rootIter.hasNext()) return;
  const rootFolder = rootIter.next();

  const targets = ['captures', 'test-results'];
  for (let i = 0; i < targets.length; i++) {
    const subIter = rootFolder.getFoldersByName(targets[i]);
    if (!subIter.hasNext()) continue;
    const subFolder = subIter.next();

    const dayFolders = subFolder.getFolders();
    while (dayFolders.hasNext()) {
      const dayFolder = dayFolders.next();
      const files = dayFolder.getFiles();
      let remaining = 0;
      while (files.hasNext()) {
        const file = files.next();
        if (file.getDateCreated().getTime() < cutoffMs) {
          file.setTrashed(true);
        } else {
          remaining++;
        }
      }
      if (remaining === 0 && !dayFolder.getFolders().hasNext()) {
        dayFolder.setTrashed(true);
      }
    }
  }
}

function verifyToken(inputToken) {
  if (typeof inputToken !== 'string' || inputToken.length === 0) return false;
  const raw = PropertiesService.getScriptProperties().getProperty('ALLOWED_TOKENS') || '';
  const tokens = raw.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  if (tokens.length === 0) return false;

  let matched = false;
  for (let i = 0; i < tokens.length; i++) {
    if (constantTimeEqual(inputToken, tokens[i])) {
      matched = true;
    }
  }
  return matched;
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function getOrCreateFolder(parent, name) {
  const iter = parent.getFoldersByName(name);
  if (iter.hasNext()) return iter.next();
  return parent.createFolder(name);
}

function stripDataUrlPrefix(b64) {
  const idx = b64.indexOf(',');
  if (b64.indexOf('data:') === 0 && idx !== -1) {
    return b64.slice(idx + 1);
  }
  return b64;
}

function parseIsoOrNow(iso) {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? new Date() : d;
}

function sanitizeKey(val) {
  if (typeof val !== 'string') return '';
  return val.replace(/[^a-zA-Z0-9\-_]/g, '').slice(0, 64);
}

function sanitizeSegment(val, maxLen) {
  const cleaned = String(val || '').replace(/[^a-zA-Z0-9\-_]/g, '_').slice(0, maxLen);
  return cleaned || 'unknown';
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

