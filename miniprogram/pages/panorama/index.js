const api = require('../../services/api');
const { source, canShow } = require('../../utils/qsy-panorama');
const { createViewer, gesture, move } = require('./viewer');

const initialCamera = () => ({ yaw: 0, pitch: 0, fov: 1.35 });
const failure = '全景加载失败，请检查网络或稍后重试';

let sequence = 0;

function clearTexture(run) {
  if (!run.file) return;
  try { wx.getFileSystemManager().unlinkSync(run.file); } catch (_) { /* already removed */ }
  run.file = null;
}

Page({
  data: { message: '正在加载全景…', rotating: false, retryable: false },
  onLoad(options) {
    this.houseId = options.id;
  },
  onReady() {
    this.ready = true;
    this.load();
  },
  onShow() {
    if (this.ready) this.load();
  },
  onHide() {
    this.release();
    this.setData({ message: '正在加载全景…', retryable: false });
  },
  onUnload() {
    this.ready = false;
    this.release();
  },
  release() {
    const run = this.active;
    this.active = null;
    if (!run) return;
    clearTexture(run);
    clearTimeout(run.timer);
    if (run.frame != null) run.canvas.cancelAnimationFrame(run.frame);
    if (run.image) {
      run.image.onload = null;
      run.image.onerror = null;
    }
    if (run.viewer) run.viewer.destroy();
  },
  fail(run, message = failure, retryable = true) {
    if (this.active !== run) return;
    this.release();
    this.setData({ message, retryable, rotating: false });
  },
  async load() {
    this.release();
    const run = this.active = { camera: initialCamera(), deadline: Date.now() + 15000 };
    this.setData({ message: '正在加载全景…', rotating: false, retryable: false });
    const unavailable = () => this.fail(run, '该房源暂未开放全景参考', false);
    if (!source || api.isDemo() || !this.houseId) return unavailable();
    run.timer = setTimeout(() => this.fail(run), 15000);
    try {
      const house = await api.getHouse(this.houseId);
      if (this.active !== run) return;
      if (!canShow(house, this.houseId)) return unavailable();
      this.createSelectorQuery().select('#scene').fields({ node: true, size: true }).exec(results => {
        if (this.active !== run) return;
        try {
          const { node, width, height } = results[0];
          if (!node || !width || !height) return this.fail(run);
          run.canvas = node;
          run.height = height;
          const ratio = Math.min(2, wx.getWindowInfo().pixelRatio || 1);
          node.width = Math.round(width * ratio);
          node.height = Math.round(height * ratio);
          const gl = node.getContext('webgl', { antialias: false, alpha: false, preserveDrawingBuffer: true });
          if (!gl) return this.fail(run);
          const image = run.image = node.createImage();
          const photo = source();
          const inline = () => {
            if (this.active !== run) return;
            clearTexture(run);
            image.onerror = () => this.fail(run);
            try { image.src = 'data:image/webp;base64,' + photo; } catch (_) { this.fail(run); }
          };
          image.onerror = inline;
          image.onload = () => {
            if (this.active !== run) return;
            try {
              if (image.width !== 2880 || image.height !== 1440) return this.fail(run);
              run.viewer = createViewer(node, image, gl);
              clearTexture(run);
              this.schedule(run);
            } catch (_) { this.fail(run); }
          };
          try {
            const file = wx.env.USER_DATA_PATH + '/qsy-view-' + Date.now() + '-' + (++sequence) + '.webp';
            wx.getFileSystemManager().writeFileSync(file, photo, 'base64');
            run.file = file;
            image.src = file;
          } catch (_) { inline(); }
        } catch (_) { this.fail(run); }
      });
    } catch (_) { this.fail(run); }
  },
  schedule(run) {
    if (run.frame != null) return;
    run.frame = run.canvas.requestAnimationFrame(() => {
      if (this.active !== run) return;
      run.frame = null;
      try {
        const now = Date.now();
        if (this.data.rotating) run.camera.yaw += Math.min(100, now - run.lastFrame) * 0.00018;
        run.lastFrame = now;
        run.viewer.draw(run.camera);
        if (!run.drawn) {
          if (Date.now() >= run.deadline) return this.fail(run);
          clearTimeout(run.timer);
          run.drawn = true;
          this.setData({ message: '' });
        }
        if (this.data.rotating) this.schedule(run);
      } catch (_) { this.fail(run); }
    });
  },
  startTouch(event) {
    const run = this.active;
    if (!run || !run.drawn) return;
    run.previous = gesture(event.touches);
    if (this.data.rotating) this.setData({ rotating: false });
  },
  moveTouch(event) {
    const run = this.active;
    if (!run || !run.drawn) return;
    const next = gesture(event.touches);
    move(run.camera, run.previous, next, run.height);
    run.previous = next;
    this.schedule(run);
  },
  toggle() {
    const run = this.active;
    if (!run || !run.drawn) return;
    this.setData({ rotating: !this.data.rotating });
    this.schedule(run);
  },
  resetView() {
    const run = this.active;
    if (!run || !run.drawn) return;
    run.camera = initialCamera();
    this.setData({ rotating: false });
    this.schedule(run);
  },
});
