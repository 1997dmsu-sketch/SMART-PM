const api = require('../../services/api');
const { source, canShow } = require('../../utils/qsy-panorama');
const { createViewer, gesture, move } = require('./viewer');

const initialCamera = () => ({ yaw: 0, pitch: 0, fov: 1.35 });
const errors = {
  query: '房源查询失败，请检查网络后重试',
  canvas: '全景画布未就绪，请退出后重试',
  webgl: '无法启动 3D 画面，请更新微信后重试',
  decode: '全景图片解码失败，请重试',
  render: '全景画面渲染失败，请重试',
};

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
    clearTimeout(run.fallback);
    clearTimeout(run.timer);
    if (run.frame != null) run.canvas.cancelAnimationFrame(run.frame);
    if (run.image) {
      run.image.onload = null;
      run.image.onerror = null;
    }
    if (run.viewer) run.viewer.destroy();
  },
  fail(run, message = errors[run.stage], retryable = true) {
    if (this.active !== run) return;
    this.release();
    this.setData({ message, retryable, rotating: false });
  },
  async load() {
    this.release();
    const run = this.active = { stage: 'query', camera: initialCamera(), deadline: Date.now() + 15000 };
    this.setData({ message: '正在加载全景…', rotating: false, retryable: false });
    const unavailable = () => this.fail(run, '该房源暂未开放全景参考', false);
    if (!source || api.isDemo() || !this.houseId) return unavailable();
    run.timer = setTimeout(() => this.fail(run), 15000);
    try {
      const house = await api.getHouse(this.houseId);
      if (this.active !== run) return;
      if (!canShow(house, this.houseId)) return unavailable();
      run.stage = 'canvas';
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
          run.stage = 'webgl';
          const gl = node.getContext('webgl', { antialias: false, alpha: false, preserveDrawingBuffer: true });
          if (!gl) return this.fail(run);
          const limit = gl.getParameter(gl.MAX_TEXTURE_SIZE);
          this.loadTexture(run, gl, limit > 0 && limit < 2880);
        } catch (_) { this.fail(run); }
      });
    } catch (_) { this.fail(run); }
  },
  loadTexture(run, gl, compatible) {
    if (this.active !== run) return;
    clearTimeout(run.fallback);
    clearTexture(run);
    run.stage = 'decode';
    if (run.image) run.image.onload = run.image.onerror = null;
    const previous = run.viewer;
    run.viewer = null;
    if (previous) previous.destroy();
    const retry = () => {
      if (this.active !== run || run.drawn) return;
      if (compatible || Date.now() >= run.deadline) return this.fail(run);
      this.loadTexture(run, gl, true);
    };
    try {
      const image = run.image = run.canvas.createImage();
      const current = () => this.active === run && run.image === image && !run.drawn;
      const photo = compatible ? require('../../assets/qsy-compatible') : source();
      const type = compatible ? 'jpeg' : 'webp';
      const inline = () => {
        if (!current()) return;
        clearTexture(run);
        image.onerror = () => { if (current()) retry(); };
        try { image.src = 'data:image/' + type + ';base64,' + photo; } catch (_) { retry(); }
      };
      image.onerror = inline;
      image.onload = () => {
        if (!current()) return;
        if (image.width !== (compatible ? 2048 : 2880) || image.height !== image.width / 2) return retry();
        run.stage = 'render';
        try {
          run.viewer = createViewer(run.canvas, image, gl);
          // Draw immediately as in 0.2.8, even when animation frames are throttled.
          run.viewer.draw(run.camera);
          if (Date.now() >= run.deadline) return this.fail(run);
          run.lastFrame = Date.now();
          run.drawn = true;
          clearTimeout(run.fallback);
          clearTimeout(run.timer);
          clearTexture(run);
          this.setData({ message: '' });
        } catch (_) { retry(); }
      };
      if (!compatible) {
        const wait = Math.min(5000, Math.max(0, (run.deadline - Date.now()) / 2));
        run.fallback = setTimeout(() => { if (current()) retry(); }, wait);
      }
      try {
        const file = wx.env.USER_DATA_PATH + '/qsy-view-' + Date.now() + '-' + (++sequence) + (compatible ? '.jpg' : '.webp');
        wx.getFileSystemManager().writeFileSync(file, photo, 'base64');
        run.file = file;
        image.src = file;
      } catch (_) { inline(); }
    } catch (_) { retry(); }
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
