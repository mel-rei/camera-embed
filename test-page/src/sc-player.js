const DEFAULT_MANIFEST = {
  basePath: '../assets/sc/',
  categories: {
    person: { fps: 24, frames: [], video: { webm: '', mov: '' } },
    food: { fps: 12, frames: [], video: { webm: '', mov: '' } },
    animal: { fps: 16, frames: [], video: { webm: '', mov: '' } },
    object: { fps: 15, frames: [], video: { webm: '', mov: '' } },
    unknown: { fps: 6, frames: [], video: { webm: '', mov: '' } }
  }
};

const PLACEHOLDER_COLORS = {
  person: '#FF3B30',
  food: '#FF9500',
  animal: '#34C759',
  object: '#007AFF',
  unknown: '#636366'
};

export class ScPlayer {
  constructor(canvasEl, videoEl, manifestUrl = '../assets/sc/manifest.json') {
    this.canvasEl = canvasEl;
    this.ctx = canvasEl.getContext('2d');
    this.videoEl = videoEl;
    this.manifestUrl = manifestUrl;
    this.manifest = DEFAULT_MANIFEST;
    this.imageCache = new Map();
    this.rafId = null;
    this.activeCategory = null;
    this.opacity = 0.75;
    this.setOpacity(this.opacity);
  }

  async init() {
    this.manifest = await this.loadManifest(this.manifestUrl, DEFAULT_MANIFEST);
    // 2人目のキャラ (ペンちゃん) のマニフェストがあれば読み込む。
    // 無ければ SC のみで動作する (ランダム選択の対象はある分だけ)。
    this.penchanManifest = await this.loadManifest('../assets/penchan/manifest.json', null);
  }

  async loadManifest(url, fallback) {
    try {
      const res = await fetch(url, { cache: 'no-cache' });
      if (res.ok) {
        const json = await res.json();
        if (json && json.categories) {
          return json;
        }
      }
    } catch (_) {}
    return fallback;
  }

  // 認識のたびにキャラをランダムで選ぶ。使えるマニフェストだけが候補。
  pickCharacterManifest() {
    const options = [this.manifest];
    if (this.penchanManifest) options.push(this.penchanManifest);
    return options[Math.floor(Math.random() * options.length)];
  }

  setOpacity(value) {
    const clamped = Math.min(1, Math.max(0, Number(value) || 0));
    this.opacity = clamped;
    this.canvasEl.style.opacity = String(clamped);
    this.videoEl.style.opacity = String(clamped);
  }

  stop() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.activeCategory = null;
    this.ctx.clearRect(0, 0, this.canvasEl.width, this.canvasEl.height);
    this.canvasEl.classList.add('hidden');
    try {
      this.videoEl.pause();
      this.videoEl.removeAttribute('src');
      this.videoEl.load();
    } catch (_) {}
    this.videoEl.classList.add('hidden');
  }

  // onStart は踊りが実際に表示され始めた時点で呼ばれる (素材の読み込み
  // 待ちの間、呼び出し側が「少々お待ちください」を出すために使う)。
  async play(category, onStart) {
    this.stop();
    const man = this.pickCharacterManifest();
    const cat = man.categories && man.categories[category]
      ? category
      : 'unknown';
    this.activeCategory = cat;

    const entry = man.categories[cat] || { fps: 12, frames: [], video: {} };
    const basePath = man.basePath || '../assets/sc/';

    const videoPlayed = await this.tryPlayTransparentVideo(entry.video, basePath, cat);
    if (this.activeCategory !== cat) {
      return;
    }
    if (videoPlayed) {
      if (typeof onStart === 'function') onStart();
      return;
    }

    const images = await this.loadFrames(entry.frames || [], basePath);
    if (this.activeCategory !== cat) {
      return;
    }

    this.canvasEl.classList.remove('hidden');
    if (images.length > 0) {
      this.startImageSequenceLoop(images, entry.fps || 12);
    } else {
      this.startPlaceholderLoop(cat);
    }
    if (typeof onStart === 'function') onStart();
  }

  pickSupportedVideoUrl(videoCfg, basePath) {
    if (!videoCfg || typeof videoCfg !== 'object') return '';
    const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
    if (isSafari && videoCfg.mov && this.videoEl.canPlayType('video/quicktime; codecs="hvc1"')) {
      return this.resolvePath(basePath, videoCfg.mov);
    }
    if (!isSafari && videoCfg.webm && this.videoEl.canPlayType('video/webm; codecs="vp9"')) {
      return this.resolvePath(basePath, videoCfg.webm);
    }
    return '';
  }

  tryPlayTransparentVideo(videoCfg, basePath, expectedCat) {
    const url = this.pickSupportedVideoUrl(videoCfg, basePath);
    if (!url) return Promise.resolve(false);

    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        this.videoEl.onloadeddata = null;
        this.videoEl.onerror = null;
        if (ok && this.activeCategory === expectedCat) {
          this.videoEl.classList.remove('hidden');
          this.videoEl.play().catch(() => {});
          resolve(true);
        } else {
          this.videoEl.classList.add('hidden');
          resolve(false);
        }
      };

      this.videoEl.onloadeddata = () => done(true);
      this.videoEl.onerror = () => done(false);
      this.videoEl.src = url;
      this.videoEl.load();
    });
  }

  async loadFrames(framePaths, basePath) {
    if (!Array.isArray(framePaths) || framePaths.length === 0) return [];
    // 72枚を直列に読むと待ち時間が長いため、並列に読んで順序を保つ。
    const loaded = await Promise.all(
      framePaths.map((rel) => this.loadSingleImage(this.resolvePath(basePath, rel)))
    );
    return loaded.filter(Boolean);
  }

  loadSingleImage(url) {
    if (this.imageCache.has(url)) {
      return Promise.resolve(this.imageCache.get(url));
    }
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        this.imageCache.set(url, img);
        resolve(img);
      };
      img.onerror = () => resolve(null);
      img.src = url;
    });
  }

  resolvePath(basePath, rel) {
    if (/^https?:\/\//i.test(rel) || rel.startsWith('/')) return rel;
    return basePath.replace(/\/+$/, '') + '/' + rel.replace(/^\/+/, '');
  }

  startImageSequenceLoop(images, fps) {
    const frameInterval = 1000 / Math.max(1, fps);
    let lastTime = performance.now();
    let idx = 0;

    const render = (now) => {
      if (!this.activeCategory) return;
      if (now - lastTime >= frameInterval) {
        lastTime = now;
        const img = images[idx % images.length];
        idx++;
        this.ctx.clearRect(0, 0, 512, 512);
        this.ctx.drawImage(img, 0, 0, 512, 512);
      }
      this.rafId = requestAnimationFrame(render);
    };

    this.ctx.clearRect(0, 0, 512, 512);
    this.ctx.drawImage(images[0], 0, 0, 512, 512);
    this.rafId = requestAnimationFrame(render);
  }

  startPlaceholderLoop(category) {
    const color = PLACEHOLDER_COLORS[category] || PLACEHOLDER_COLORS.unknown;
    const startTs = performance.now();

    const render = (now) => {
      if (!this.activeCategory) return;
      const t = (now - startTs) / 1000;
      const ctx = this.ctx;
      ctx.clearRect(0, 0, 512, 512);

      let offsetX = 0;
      let offsetY = 0;
      let scaleX = 1;
      let armAngle = 0;
      let legSwing = 0;

      if (category === 'person') {
        const phase = t * Math.PI * 4;
        offsetX = Math.sin(phase) * 42;
        offsetY = -Math.abs(Math.cos(phase)) * 18;
        armAngle = Math.sin(phase) * 0.9;
        legSwing = Math.cos(phase) * 24;
      } else if (category === 'food') {
        const phase = t * Math.PI * 1.67;
        offsetX = Math.sin(phase) * 65;
        armAngle = Math.sin(phase) * 0.45;
      } else if (category === 'animal') {
        const phase = t * Math.PI * 2.85;
        offsetY = -Math.abs(Math.sin(phase)) * 75;
        armAngle = Math.abs(Math.sin(phase)) * 0.7;
        legSwing = Math.sin(phase) * 14;
      } else if (category === 'object') {
        const phase = t * Math.PI * 1.33;
        scaleX = Math.cos(phase);
        if (Math.abs(scaleX) < 0.12) scaleX = scaleX >= 0 ? 0.12 : -0.12;
        armAngle = 0.5;
      } else {
        const phase = t * Math.PI;
        offsetY = Math.sin(phase) * 4;
        armAngle = 0.08;
      }

      ctx.save();
      ctx.translate(256 + offsetX, 270 + offsetY);
      ctx.scale(scaleX, 1);

      ctx.fillStyle = color;
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 8;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      ctx.beginPath();
      ctx.arc(0, -110, 38, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(0, -70);
      ctx.lineTo(-42, 40);
      ctx.lineTo(42, 40);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(-22, -45);
      ctx.lineTo(-85, -45 - Math.sin(armAngle) * 55);
      ctx.moveTo(22, -45);
      ctx.lineTo(85, -45 + Math.sin(armAngle) * 55);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(-18, 40);
      ctx.lineTo(-28 - legSwing, 130);
      ctx.moveTo(18, 40);
      ctx.lineTo(28 + legSwing, 130);
      ctx.stroke();

      ctx.restore();
      this.rafId = requestAnimationFrame(render);
    };

    this.rafId = requestAnimationFrame(render);
  }
}

