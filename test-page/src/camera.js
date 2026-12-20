export class RearCamera {
  constructor(videoEl) {
    this.videoEl = videoEl;
    this.stream = null;
  }

  async start() {
    if (!window.isSecureContext) {
      throw new Error('HTTPS環境が必要です');
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      throw new Error('このブラウザはカメラに対応していません');
    }

    this.stop();

    const constraints = {
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 }
      }
    };

    this.stream = await navigator.mediaDevices.getUserMedia(constraints);
    this.videoEl.srcObject = this.stream;
    await this.videoEl.play();
  }

  stop() {
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try { track.stop(); } catch (_) {}
      }
      this.stream = null;
    }
    this.videoEl.srcObject = null;
  }

  captureToCanvas(targetCanvas, maxLongEdge = 1024) {
    const vw = this.videoEl.videoWidth;
    const vh = this.videoEl.videoHeight;
    if (!vw || !vh) {
      throw new Error('カメラ映像の準備ができていません');
    }

    const scale = Math.min(1, maxLongEdge / Math.max(vw, vh));
    const w = Math.max(1, Math.round(vw * scale));
    const h = Math.max(1, Math.round(vh * scale));

    targetCanvas.width = w;
    targetCanvas.height = h;
    const ctx = targetCanvas.getContext('2d');
    ctx.drawImage(this.videoEl, 0, 0, w, h);

    return { width: w, height: h };
  }
}

