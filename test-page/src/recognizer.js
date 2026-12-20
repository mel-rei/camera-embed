const MEDIAPIPE_VISION_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs';
const MEDIAPIPE_WASM_DIR = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
const MODEL_ASSET_URL = 'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite';
const SCORE_THRESHOLD = 0.45;
const INFERENCE_MAX_EDGE = 640;

const FOOD_LABELS = new Set([
  'banana', 'apple', 'sandwich', 'orange', 'broccoli',
  'carrot', 'hot dog', 'pizza', 'donut', 'cake'
]);

const ANIMAL_LABELS = new Set([
  'bird', 'cat', 'dog', 'horse', 'sheep',
  'cow', 'elephant', 'bear', 'zebra', 'giraffe'
]);

export const CATEGORY_META = {
  person: { id: 'person', labelJa: '人', labelEn: 'PERSON', bgColor: '#FF3B30' },
  food: { id: 'food', labelJa: '食べ物', labelEn: 'FOOD', bgColor: '#FF9500' },
  animal: { id: 'animal', labelJa: '動物', labelEn: 'ANIMAL', bgColor: '#34C759' },
  object: { id: 'object', labelJa: '物', labelEn: 'OBJECT', bgColor: '#007AFF' },
  unknown: { id: 'unknown', labelJa: '不明', labelEn: 'UNKNOWN', bgColor: '#636366' }
};

export function mapCocoToCategory(rawLabel) {
  const label = String(rawLabel || '').toLowerCase().trim();
  if (!label) return 'unknown';
  if (label === 'person') return 'person';
  if (FOOD_LABELS.has(label)) return 'food';
  if (ANIMAL_LABELS.has(label)) return 'animal';
  return 'object';
}

export class LocalRecognizer {
  constructor() {
    this.detector = null;
    this.ready = false;
    this.modelName = 'mediapipe-efficientdet-lite0-0.10.14';
    this.workCanvas = document.createElement('canvas');
  }

  async init() {
    const visionModule = await import(MEDIAPIPE_VISION_URL);
    const { FilesetResolver, ObjectDetector } = visionModule;
    const vision = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_DIR);
    this.detector = await ObjectDetector.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath: MODEL_ASSET_URL,
        delegate: 'CPU'
      },
      scoreThreshold: SCORE_THRESHOLD,
      maxResults: 10,
      runningMode: 'IMAGE'
    });
    this.ready = true;
  }

  detect(sourceCanvas) {
    if (!this.ready || !this.detector) {
      throw new Error('Recognizer not initialized');
    }

    const sw = sourceCanvas.width;
    const sh = sourceCanvas.height;
    const scale = Math.min(1, INFERENCE_MAX_EDGE / Math.max(sw, sh));
    const iw = Math.max(1, Math.round(sw * scale));
    const ih = Math.max(1, Math.round(sh * scale));

    this.workCanvas.width = iw;
    this.workCanvas.height = ih;
    const ctx = this.workCanvas.getContext('2d');
    ctx.drawImage(sourceCanvas, 0, 0, iw, ih);

    const raw = this.detector.detect(this.workCanvas);
    const detections = (raw && Array.isArray(raw.detections) ? raw.detections : [])
      .map((d) => {
        const top = d.categories && d.categories[0] ? d.categories[0] : null;
        if (!top) return null;
        const cocoLabel = String(top.categoryName || '').toLowerCase();
        const score = Number(top.score) || 0;
        if (score < SCORE_THRESHOLD) return null;
        return {
          coco_label: cocoLabel,
          category: mapCocoToCategory(cocoLabel),
          score: Math.round(score * 10000) / 10000
        };
      })
      .filter(Boolean);

    if (detections.length === 0) {
      return {
        category: 'unknown',
        label_ja: CATEGORY_META.unknown.labelJa,
        label_en: CATEGORY_META.unknown.labelEn,
        confidence: 0,
        model_name: this.modelName,
        selection_mode: 'none',
        raw_detections: []
      };
    }

    const picked = detections[Math.floor(Math.random() * detections.length)];
    const meta = CATEGORY_META[picked.category] || CATEGORY_META.unknown;

    return {
      category: meta.id,
      label_ja: meta.labelJa,
      label_en: meta.labelEn,
      confidence: picked.score,
      model_name: this.modelName,
      selection_mode: detections.length > 1 ? 'random_from_detected' : 'single',
      raw_detections: detections
    };
  }
}

