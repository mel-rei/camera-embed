// camera-embed-relay
//
// Cloudflare Worker relay that sits in front of the Google Apps Script
// receiver. Browser clients (GitHub Pages test page / embed component)
// POST to this Worker WITHOUT any token. The Worker injects the shared
// token from its server-side secret and forwards the payload to the
// Apps Script web app, then returns the receiver's JSON as-is.
//
// Required environment (set in the Cloudflare dashboard, never in code):
//   RECEIVER_URL  : Apps Script web app URL (https://script.google.com/macros/s/.../exec)
//   SHARED_TOKEN  : secret; same value as the Apps Script ALLOWED_TOKENS property
// Optional:
//   ALLOWED_ORIGINS : comma-separated CORS origins
//                     (default: https://mel-rei.github.io)
//
// The token and payload contents are never logged.

const DEFAULT_ALLOWED_ORIGINS = ['https://mel-rei.github.io'];

// Outer guard only. The Apps Script receiver enforces its own stricter
// body limit (MAX_BODY_CHARS = 4,000,000 chars) and returns
// PAYLOAD_TOO_LARGE, so this cap just stops absurd uploads early.
const MAX_BODY_BYTES = 8 * 1024 * 1024;

function getAllowedOrigins(env) {
  if (env && typeof env.ALLOWED_ORIGINS === 'string' && env.ALLOWED_ORIGINS.trim() !== '') {
    const list = env.ALLOWED_ORIGINS.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    if (list.length > 0) return list;
  }
  return DEFAULT_ALLOWED_ORIGINS;
}

function corsHeadersFor(request, env) {
  const origin = request.headers.get('Origin') || '';
  if (origin && getAllowedOrigins(env).indexOf(origin) !== -1) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Vary': 'Origin'
    };
  }
  return null;
}

function jsonResponse(obj, status, corsHeaders) {
  const headers = { 'Content-Type': 'application/json;charset=utf-8' };
  if (corsHeaders) {
    for (const k in corsHeaders) headers[k] = corsHeaders[k];
  }
  return new Response(JSON.stringify(obj), { status: status, headers: headers });
}

export default {
  async fetch(request, env) {
    const cors = corsHeadersFor(request, env);
    const origin = request.headers.get('Origin') || '';

    // CORS preflight (browser clients send Content-Type: text/plain, which
    // is a simple request, but answer preflight correctly anyway).
    if (request.method === 'OPTIONS') {
      if (!cors) {
        return jsonResponse({ ok: false, code: 'FORBIDDEN_ORIGIN' }, 403, null);
      }
      const headers = {
        'Access-Control-Allow-Origin': cors['Access-Control-Allow-Origin'],
        'Vary': 'Origin',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400'
      };
      return new Response(null, { status: 204, headers: headers });
    }

    if (request.method !== 'POST') {
      return jsonResponse({ ok: false, code: 'METHOD_NOT_ALLOWED', message: 'POST only' }, 405, cors);
    }

    // Browser calls from origins outside the allowlist are rejected.
    // Requests without an Origin header (non-browser tools) are let
    // through: they still need a valid payload, and the receiver's own
    // token check (with the injected secret) is the real gate.
    if (origin && !cors) {
      return jsonResponse({ ok: false, code: 'FORBIDDEN_ORIGIN' }, 403, null);
    }

    if (!env || !env.RECEIVER_URL || !env.SHARED_TOKEN) {
      return jsonResponse({ ok: false, code: 'RELAY_NOT_CONFIGURED' }, 500, cors);
    }

    const contentLength = Number(request.headers.get('Content-Length') || 0);
    if (contentLength > MAX_BODY_BYTES) {
      return jsonResponse({ ok: false, code: 'PAYLOAD_TOO_LARGE' }, 413, cors);
    }

    const bodyText = await request.text();
    if (new TextEncoder().encode(bodyText).length > MAX_BODY_BYTES) {
      return jsonResponse({ ok: false, code: 'PAYLOAD_TOO_LARGE' }, 413, cors);
    }

    let payload;
    try {
      payload = JSON.parse(bodyText);
    } catch (_) {
      return jsonResponse({ ok: false, code: 'INVALID_REQUEST', message: 'Invalid JSON' }, 400, cors);
    }
    if (!payload || typeof payload !== 'object') {
      return jsonResponse({ ok: false, code: 'INVALID_REQUEST', message: 'Invalid payload' }, 400, cors);
    }

    // The relay is the only place the token exists on the client path:
    // whatever the client sent (empty or absent) is overwritten here.
    payload.token = env.SHARED_TOKEN;

    let upstream;
    try {
      upstream = await fetch(env.RECEIVER_URL, {
        method: 'POST',
        redirect: 'follow',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload)
      });
    } catch (_) {
      return jsonResponse({ ok: false, code: 'RELAY_UPSTREAM_ERROR' }, 502, cors);
    }

    // Apps Script answers via a redirect to script.googleusercontent.com;
    // fetch follows it and the final body is the receiver's JSON.
    const responseText = await upstream.text();
    const headers = {
      'Content-Type': upstream.headers.get('Content-Type') || 'application/json;charset=utf-8'
    };
    if (cors) {
      for (const k in cors) headers[k] = cors[k];
    }
    return new Response(responseText, { status: upstream.status, headers: headers });
  }
};
