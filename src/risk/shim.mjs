// shim.mjs —— 最小浏览器环境，让官方 banti SDK 原样在 Node vm 里跑。
// 只有本文件是插件自写；vendor/banti/*.js 原件一字不改，由 sdk-loader 在 vm 里加载。
// 设计依据见 docs/risk-analysis.md §4。关键约束：
//   - window === globalThis 自引用；绝不暴露 Buffer/process/require/Deno（SDK 反 bot 检测）。
//   - localStorage 必须真能用（SDK `or` 门禁，docs §4）。
//   - XMLHttpRequest / fetch 背后接 fetchImpl，SDK 自身出站（banti/dr、sofire）可被 mock/拦截。
//   - Function.prototype.toString 原生形，过 SDK 的 Fi/Di 原生函数检测（docs §4）。
//   - 定时器 unref + 跟踪 + dispose：不阻塞进程退出；setInterval 是 SDK 自身行为，非插件自写。
import { Buffer } from 'node:buffer';
import { webcrypto } from 'node:crypto';

const noop = () => {};

// 共享的「原生形」toString：自身 toString 亦原生形，过 SDK 的 Fi/Di 双重检测（docs §4）。
// 跨 realm 安全：直接作为每个桩函数的 own toString，不依赖 vm 的 Function.prototype。
function nativeToString() {
  if (this === nativeToString) return 'function toString() { [native code] }';
  return 'function ' + (this && this.name ? this.name : '') + '() { [native code] }';
}
nativeToString.toString = nativeToString;
Object.defineProperty(nativeToString, 'name', { value: 'toString', configurable: true });

// 把函数标记为「原生形」：own toString 指向 nativeToString。
function native(fn, name) {
  try { Object.defineProperty(fn, 'name', { value: name || fn.name || '', configurable: true }); } catch {}
  try { fn.toString = nativeToString; } catch {}
  fn.__shimNative = true;
  return fn;
}

function makeStorage() {
  const map = new Map();
  const storage = {
    get length() { return map.size; },
    key: native((i) => Array.from(map.keys())[i ?? 0] ?? null, 'key'),
    getItem: native((k) => (map.has(String(k)) ? map.get(String(k)) : null), 'getItem'),
    setItem: native((k, v) => { map.set(String(k), String(v)); }, 'setItem'),
    removeItem: native((k) => { map.delete(String(k)); }, 'removeItem'),
    clear: native(() => { map.clear(); }, 'clear'),
  };
  return storage;
}

// 2d canvas 桩：覆盖 docs §4 画布面全部方法，no-op + 固定 toDataURL。
function make2D() {
  const ctx = {
    canvas: null,
    fillStyle: '#000', strokeStyle: '#000', font: '10px sans-serif',
    textBaseline: 'alphabetic', textAlign: 'start', globalCompositeOperation: 'source-over',
    globalAlpha: 1, lineWidth: 1, lineCap: 'butt', lineJoin: 'miter', miterLimit: 10,
    shadowBlur: 0, shadowColor: 'rgba(0,0,0,0)', shadowOffsetX: 0, shadowOffsetY: 0,
    lineDashOffset: 0, imageSmoothingEnabled: true,
  };
  const methods = ['rect','fillRect','strokeRect','clearRect','beginPath','closePath','moveTo','lineTo',
    'arc','arcTo','quadraticCurveTo','bezierCurveTo','fill','stroke','clip','save','restore','translate',
    'rotate','scale','transform','setTransform','resetTransform','drawImage','putImageData','fillText',
    'strokeText','setLineDash','getLineDash','createLinearGradient','createRadialGradient','createPattern',
    'ellipse','roundRect'];
  for (const m of methods) ctx[m] = native(function () { return undefined; }, m);
  ctx.isPointInPath = native(() => false, 'isPointInPath');
  ctx.isPointInStroke = native(() => false, 'isPointInStroke');
  ctx.measureText = native((t) => ({ width: String(t ?? '').length * 6, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2 }), 'measureText');
  ctx.getImageData = native((x, y, w, h) => ({ data: new Uint8ClampedArray(Math.max(1, (w | 0) * (h | 0) * 4)), width: w | 0, height: h | 0, colorSpace: 'srgb' }), 'getImageData');
  ctx.createImageData = native((w, h) => ({ data: new Uint8ClampedArray(Math.max(1, (w | 0) * (h | 0) * 4)), width: w | 0, height: h | 0 }), 'createImageData');
  ctx.getLineDash = native(() => [], 'getLineDash');
  ctx.createLinearGradient = native(() => ({ addColorStop: native(noop, 'addColorStop') }), 'createLinearGradient');
  ctx.createRadialGradient = native(() => ({ addColorStop: native(noop, 'addColorStop') }), 'createRadialGradient');
  ctx.createPattern = native(() => ({}), 'createPattern');
  return ctx;
}

// WebGL 桩：getParameter 返回常量、getExtension null、getSupportedExtensions []。
function makeWebGL(canvas) {
  const consts = {
    VENDOR: 0x1F00, RENDERER: 0x1F01, VERSION: 0x1F02, SHADING_LANGUAGE_VERSION: 0x8B8C,
    MAX_TEXTURE_SIZE: 0x0D33, MAX_RENDERBUFFER_SIZE: 0x84E8, MAX_VIEWPORT_DIMS: 0x0D3A,
    MAX_VERTEX_ATTRIBS: 0x8869, MAX_TEXTURE_IMAGE_UNITS: 0x8872, MAX_CUBE_MAP_TEXTURE_SIZE: 0x851C,
    ALIASED_LINE_WIDTH_RANGE: 0x846E, ALIASED_POINT_SIZE_RANGE: 0x846D, SAMPLES: 0x80A9,
    SUBPIXEL_BITS: 0x0D50, DEPTH_BITS: 0x0D56, STENCIL_BITS: 0x0D57,
    MAX_VERTEX_UNIFORM_VECTORS: 0x8DFB, MAX_FRAGMENT_UNIFORM_VECTORS: 0x8DFD, MAX_VARYING_VECTORS: 0x8DFC,
  };
  const gl = { canvas, drawingBufferWidth: canvas?.width || 1, drawingBufferHeight: canvas?.height || 1 };
  Object.assign(gl, consts);
  gl.getParameter = native((p) => {
    switch (p) {
      case consts.VENDOR: return 'WebKit';
      case consts.RENDERER: return 'WebKit WebGL';
      case consts.VERSION: return 'WebGL 1.0 (OpenGL ES 2.0 Chromium)';
      case consts.SHADING_LANGUAGE_VERSION: return 'WebGL GLSL ES 1.0 (OpenGL ES GLSL ES 1.0 Chromium)';
      case consts.MAX_TEXTURE_SIZE: return 16384;
      case consts.MAX_RENDERBUFFER_SIZE: return 16384;
      case consts.MAX_VIEWPORT_DIMS: return new Int32Array([32767, 32767]);
      case consts.MAX_VERTEX_ATTRIBS: return 16;
      case consts.MAX_TEXTURE_IMAGE_UNITS: return 16;
      case consts.MAX_CUBE_MAP_TEXTURE_SIZE: return 16384;
      case consts.ALIASED_LINE_WIDTH_RANGE: return new Float32Array([1, 1]);
      case consts.ALIASED_POINT_SIZE_RANGE: return new Float32Array([1, 1024]);
      case consts.SAMPLES: return 4;
      case consts.SUBPIXEL_BITS: return 4;
      case consts.DEPTH_BITS: return 24;
      case consts.STENCIL_BITS: return 8;
      default: return 0;
    }
  }, 'getParameter');
  gl.getExtension = native(() => null, 'getExtension');
  gl.getSupportedExtensions = native(() => [], 'getSupportedExtensions');
  gl.getContextAttributes = native(() => ({ alpha: true, antialias: true, depth: true, stencil: false, premultipliedAlpha: true, preserveDrawingBuffer: false }), 'getContextAttributes');
  gl.isContextLost = native(() => false, 'isContextLost');
  for (const m of ['createShader','shaderSource','compileShader','createProgram','attachShader','linkProgram',
    'useProgram','getAttribLocation','enableVertexAttribArray','vertexAttribPointer','drawArrays','drawElements',
    'bindBuffer','bufferData','createBuffer','viewport','clearColor','clear','enable','disable','depthFunc',
    'blendFunc','createTexture','bindTexture','texImage2D','texParameteri','generateMipmap','activeTexture',
    'pixelStorei','createFramebuffer','bindFramebuffer','framebufferTexture2D','createRenderbuffer',
    'bindRenderbuffer','renderbufferStorage','framebufferRenderbuffer','checkFramebufferStatus','readPixels',
    'getShaderPrecisionFormat','getUniformLocation','uniform1f','uniform2f','deleteShader','deleteProgram',
    'deleteBuffer','deleteTexture','deleteFramebuffer','deleteRenderbuffer','getShaderParameter',
    'getProgramParameter','getShaderInfoLog','getProgramInfoLog','finish','flush','getError','scissor',
    'colorMask','cullFace','frontFace','hint','lineWidth','polygonOffset','stencilFunc','stencilOp',
    'stencilMask','depthMask','depthRange','blendColor','blendEquation','blendFuncSeparate','clearDepth',
    'clearStencil','sampleCoverage','bindAttribLocation','getActiveAttrib','getActiveUniform',
    'getAttachedShaders','getBufferParameter','getFramebufferAttachmentParameter','getRenderbufferParameter',
    'getVertexAttrib','getVertexAttribOffset','isEnabled','isBuffer','isFramebuffer','isRenderbuffer',
    'isShader','isProgram','isTexture','validateProgram','vertexAttrib1f','vertexAttrib2f','vertexAttrib3f',
    'vertexAttrib4f','uniform1i','uniform2i','uniform3i','uniform4i','uniform1fv','uniform2fv','uniform3fv',
    'uniform4fv','uniformMatrix2fv','uniformMatrix3fv','uniformMatrix4fv','copyTexImage2D',
    'copyTexSubImage2D','texSubImage2D','compressedTexImage2D','compressedTexSubImage2D']) {
    gl[m] = native(function () { return undefined; }, m);
  }
  gl.getShaderPrecisionFormat = native(() => ({ rangeMin: 127, rangeMax: 127, precision: 23 }), 'getShaderPrecisionFormat');
  gl.getError = native(() => 0, 'getError');
  gl.checkFramebufferStatus = native(() => 0x8CD5, 'checkFramebufferStatus');
  return gl;
}

function makeElement(tag, doc) {
  const el = {
    tagName: String(tag).toUpperCase(), nodeName: String(tag).toUpperCase(), nodeType: 1,
    style: {}, dataset: {}, classList: { add: noop, remove: noop, contains: () => false, toggle: noop },
    children: [], childNodes: [], attributes: {}, ownerDocument: doc, parentNode: null, parentElement: null,
    innerHTML: '', outerHTML: '', textContent: '', innerText: '', value: '', src: '', href: '',
    width: 0, height: 0, id: '', className: '',
    appendChild: native((c) => { el.childNodes.push(c); el.children.push(c); if (c) c.parentNode = el; return c; }, 'appendChild'),
    removeChild: native((c) => { const i = el.childNodes.indexOf(c); if (i >= 0) el.childNodes.splice(i, 1); return c; }, 'removeChild'),
    insertBefore: native((c) => { el.childNodes.unshift(c); return c; }, 'insertBefore'),
    replaceChild: native((n, o) => o, 'replaceChild'),
    cloneNode: native(() => makeElement(tag, doc), 'cloneNode'),
    setAttribute: native((k, v) => { el.attributes[k] = String(v); }, 'setAttribute'),
    getAttribute: native((k) => (k in el.attributes ? el.attributes[k] : null), 'getAttribute'),
    removeAttribute: native((k) => { delete el.attributes[k]; }, 'removeAttribute'),
    hasAttribute: native((k) => k in el.attributes, 'hasAttribute'),
    addEventListener: native(noop, 'addEventListener'),
    removeEventListener: native(noop, 'removeEventListener'),
    dispatchEvent: native(() => true, 'dispatchEvent'),
    querySelector: native(() => null, 'querySelector'),
    querySelectorAll: native(() => [], 'querySelectorAll'),
    getElementsByTagName: native(() => [], 'getElementsByTagName'),
    getBoundingClientRect: native(() => ({ x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 }), 'getBoundingClientRect'),
    contains: native(() => false, 'contains'),
    closest: native(() => null, 'closest'),
    focus: native(noop, 'focus'), blur: native(noop, 'blur'), click: native(noop, 'click'),
    remove: native(noop, 'remove'),
    getContext: null, toDataURL: null,
  };
  if (String(tag).toLowerCase() === 'canvas') {
    el.width = 300; el.height = 150;
    const c2d = make2D(); c2d.canvas = el;
    let gl = null;
    el.getContext = native((type) => {
      const t = String(type).toLowerCase();
      if (t === '2d') return c2d;
      if (t === 'webgl' || t === 'experimental-webgl' || t === 'webgl2') { if (!gl) gl = makeWebGL(el); return gl; }
      return null;
    }, 'getContext');
    el.toDataURL = native(() => 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'toDataURL');
    el.toBlob = native((cb) => cb && cb(null), 'toBlob');
  }
  if (String(tag).toLowerCase() === 'iframe') {
    el.contentWindow = null; // 由 shim 装配时填一个与父一致的 navigator（docs §4 Lu）
    el.lt = false;
  }
  return el;
}

export function createBrowserShim(opts = {}) {
  const {
    ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DuMate/1.0.100 Chrome/150.0.7871.114 Electron/43.1.1 Safari/537.36',
    href = 'file:///app/index.html',
    cookie = '',
    fetchImpl = globalThis.fetch,
    storageSeed = null,
    onOutbound = null,
    timerScale = 1,
  } = opts;

  const timers = new Set();
  const intervals = new Set();
  const outbound = [];
  let disposed = false;

  const url = new URL(href);
  const location = {
    href, protocol: url.protocol, host: url.host, hostname: url.hostname, port: url.port,
    pathname: url.pathname, search: url.search, hash: url.hash, origin: url.origin === 'null' ? 'file://' : url.origin,
    ancestorOrigins: { length: 0, item: () => null, contains: () => false },
    assign: native(noop, 'assign'), replace: native(noop, 'replace'), reload: native(noop, 'reload'),
    toString: native(() => href, 'toString'),
  };

  const localStorage = makeStorage();
  const sessionStorage = makeStorage();
  if (storageSeed && typeof storageSeed === 'object') {
    for (const [k, v] of Object.entries(storageSeed)) localStorage.setItem(k, v);
  }

  const navigator = {
    userAgent: ua, appVersion: ua.replace(/^Mozilla\//, ''), platform: 'Win32',
    product: 'Gecko', productSub: '20030107', vendor: 'Google Inc.', vendorSub: '',
    appName: 'Netscape', appCodeName: 'Mozilla', language: 'zh-CN', languages: ['zh-CN', 'zh', 'en'],
    onLine: true, cookieEnabled: true, doNotTrack: null, webdriver: false,
    hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 0, pdfViewerEnabled: true,
    plugins: { length: 0, item: () => null, namedItem: () => null, refresh: native(noop, 'refresh') },
    mimeTypes: { length: 0, item: () => null, namedItem: () => null },
    connection: { effectiveType: '4g', rtt: 50, downlink: 10, saveData: false, addEventListener: native(noop, 'addEventListener'), removeEventListener: native(noop, 'removeEventListener') },
    userAgentData: {
      brands: [{ brand: 'Not;A=Brand', version: '8' }, { brand: 'Chromium', version: '150' }],
      mobile: false, platform: 'Windows',
      getHighEntropyValues: native(() => Promise.resolve({ platform: 'Windows', platformVersion: '15.0.0', architecture: 'x86', bitness: '64', model: '', uaFullVersion: '150.0.7871.114' }), 'getHighEntropyValues'),
    },
    getBattery: native(() => Promise.resolve({ charging: true, chargingTime: 0, dischargingTime: Infinity, level: 1, addEventListener: native(noop, 'addEventListener'), removeEventListener: native(noop, 'removeEventListener') }), 'getBattery'),
    mediaDevices: {
      enumerateDevices: native(() => Promise.resolve([]), 'enumerateDevices'),
      getUserMedia: native(() => Promise.reject(new Error('NotAllowedError')), 'getUserMedia'),
      addEventListener: native(noop, 'addEventListener'), removeEventListener: native(noop, 'removeEventListener'),
    },
    permissions: { query: native(() => Promise.resolve({ state: 'prompt', onchange: null, addEventListener: native(noop, 'addEventListener'), removeEventListener: native(noop, 'removeEventListener') }), 'query') },
    geolocation: { getCurrentPosition: native((s, e) => e && e({ code: 1, message: 'User denied Geolocation' }), 'getCurrentPosition'), watchPosition: native(() => 0, 'watchPosition'), clearWatch: native(noop, 'clearWatch') },
    clipboard: { writeText: native(() => Promise.resolve(), 'writeText'), readText: native(() => Promise.reject(new Error('NotAllowedError')), 'readText') },
    serviceWorker: undefined, storage: { estimate: native(() => Promise.resolve({ quota: 1073741824, usage: 0 }), 'estimate') },
    sendBeacon: native(() => true, 'sendBeacon'), javaEnabled: native(() => false, 'javaEnabled'),
    vibrate: native(() => false, 'vibrate'), getGamepads: native(() => [], 'getGamepads'),
    registerProtocolHandler: native(noop, 'registerProtocolHandler'),
  };
  // plugins/mimeTypes 需要可索引（SDK Object.getOwnPropertyNames(plugins) 检测）
  Object.defineProperty(navigator.plugins, '_keys', { value: [], enumerable: false });

  const screen = {
    width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, availLeft: 0, availTop: 0,
    colorDepth: 24, pixelDepth: 24, orientation: { type: 'landscape-primary', angle: 0, addEventListener: native(noop, 'addEventListener'), removeEventListener: native(noop, 'removeEventListener') },
  };

  const perfEpoch = Date.now();
  const performance = {
    now: native(() => Date.now() - perfEpoch, 'now'),
    timeOrigin: perfEpoch,
    timing: { navigationStart: perfEpoch, fetchStart: perfEpoch, domainLookupStart: perfEpoch, domainLookupEnd: perfEpoch, connectStart: perfEpoch, connectEnd: perfEpoch, requestStart: perfEpoch, responseStart: perfEpoch, responseEnd: perfEpoch, domLoading: perfEpoch, domInteractive: perfEpoch, domContentLoadedEventStart: perfEpoch, domContentLoadedEventEnd: perfEpoch, domComplete: perfEpoch, loadEventStart: perfEpoch, loadEventEnd: perfEpoch },
    memory: { jsHeapSizeLimit: 2147483648, totalJSHeapSize: 10485760, usedJSHeapSize: 8388608 },
    getEntries: native(() => [], 'getEntries'), getEntriesByType: native(() => [], 'getEntriesByType'), getEntriesByName: native(() => [], 'getEntriesByName'),
    mark: native(noop, 'mark'), measure: native(noop, 'measure'), clearMarks: native(noop, 'clearMarks'), clearMeasures: native(noop, 'clearMeasures'),
    addEventListener: native(noop, 'addEventListener'), removeEventListener: native(noop, 'removeEventListener'),
  };

  const history = { length: 1, state: null, scrollRestoration: 'auto',
    pushState: native(noop, 'pushState'), replaceState: native(noop, 'replaceState'),
    go: native(noop, 'go'), back: native(noop, 'back'), forward: native(noop, 'forward') };

  // ---- 事件目标 ----
  const listeners = new Map();
  const addEventListener = native((type, fn) => { if (!fn) return; const a = listeners.get(type) || []; a.push(fn); listeners.set(type, a); }, 'addEventListener');
  const removeEventListener = native((type, fn) => { const a = listeners.get(type); if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); } }, 'removeEventListener');
  const dispatchEvent = native((ev) => { const a = listeners.get(ev && ev.type) || []; for (const fn of a.slice()) { try { fn.call(env, ev); } catch {} } return true; }, 'dispatchEvent');

  // ---- document ----
  const documentElement = makeElement('html', null);
  const head = makeElement('head', null);
  const body = makeElement('body', null);
  const document = {
    nodeType: 9, nodeName: '#document', readyState: 'complete', visibilityState: 'visible', hidden: false,
    title: 'DuMate', domain: '', URL: href, documentURI: href, referrer: '', characterSet: 'UTF-8', charset: 'UTF-8',
    compatMode: 'CSS1Compat', contentType: 'text/html', designMode: 'off', dir: 'ltr',
    documentElement, head, body, activeElement: body, currentScript: null,
    cookie,
    styleSheets: [], adoptedStyleSheets: [], forms: [], images: [], links: [], scripts: [], embeds: [],
    createElement: native((tag) => makeElement(tag, document), 'createElement'),
    createElementNS: native((ns, tag) => makeElement(tag, document), 'createElementNS'),
    createTextNode: native((t) => ({ nodeType: 3, textContent: String(t), nodeValue: String(t) }), 'createTextNode'),
    createComment: native((t) => ({ nodeType: 8, textContent: String(t) }), 'createComment'),
    createDocumentFragment: native(() => makeElement('fragment', document), 'createDocumentFragment'),
    createEvent: native(() => ({ initEvent: native(noop, 'initEvent'), type: '' }), 'createEvent'),
    getElementById: native(() => null, 'getElementById'),
    getElementsByTagName: native((t) => (String(t).toLowerCase() === 'head' ? [head] : String(t).toLowerCase() === 'body' ? [body] : []), 'getElementsByTagName'),
    getElementsByClassName: native(() => [], 'getElementsByClassName'),
    getElementsByName: native(() => [], 'getElementsByName'),
    querySelector: native((s) => (s === 'head' ? head : s === 'body' ? body : s === 'html' ? documentElement : null), 'querySelector'),
    querySelectorAll: native(() => [], 'querySelectorAll'),
    addEventListener, removeEventListener, dispatchEvent,
    hasFocus: native(() => true, 'hasFocus'),
    elementFromPoint: native(() => null, 'elementFromPoint'), elementsFromPoint: native(() => [], 'elementsFromPoint'),
    getSelection: native(() => ({ rangeCount: 0, toString: () => '' }), 'getSelection'),
    execCommand: native(() => false, 'execCommand'),
    write: native(noop, 'write'), writeln: native(noop, 'writeln'), open: native(noop, 'open'), close: native(noop, 'close'),
    exitFullscreen: native(() => Promise.resolve(), 'exitFullscreen'), fullscreenElement: null, fullscreenEnabled: false,
    pictureInPictureElement: null, pointerLockElement: null, scrollingElement: body,
    defaultView: null, // 装配时填 env
  };
  documentElement.ownerDocument = head.ownerDocument = body.ownerDocument = document;

  // ---- 定时器（unref + 跟踪；setInterval 是 SDK 自身行为）----
  const scale = (ms) => Math.max(0, Math.round((Number(ms) || 0) * timerScale));
  const setTimeoutShim = native((fn, ms, ...args) => {
    if (disposed || typeof fn !== 'function') return 0;
    const id = globalThis.setTimeout(() => { timers.delete(handle); try { fn(...args); } catch {} }, scale(ms));
    const handle = { id, kind: 'timeout' };
    if (typeof id.unref === 'function') id.unref();
    timers.add(handle);
    return id;
  }, 'setTimeout');
  const clearTimeoutShim = native((id) => { if (id != null) globalThis.clearTimeout(id); }, 'clearTimeout');
  const setIntervalShim = native((fn, ms, ...args) => {
    if (disposed || typeof fn !== 'function') return 0;
    const id = globalThis.setInterval(() => { try { fn(...args); } catch {} }, Math.max(1, scale(ms)));
    const handle = { id, kind: 'interval' };
    if (typeof id.unref === 'function') id.unref();
    intervals.add(handle);
    return id;
  }, 'setInterval');
  const clearIntervalShim = native((id) => { if (id != null) globalThis.clearInterval(id); }, 'clearInterval');
  const requestAnimationFrame = native((fn) => setTimeoutShim(() => fn(Date.now()), 16), 'requestAnimationFrame');
  const cancelAnimationFrame = native((id) => clearTimeoutShim(id), 'cancelAnimationFrame');
  const requestIdleCallback = native((fn) => setTimeoutShim(() => fn({ didTimeout: false, timeRemaining: () => 50 }), 1), 'requestIdleCallback');
  const cancelIdleCallback = native((id) => clearTimeoutShim(id), 'cancelIdleCallback');
  const queueMicrotaskShim = native((fn) => { Promise.resolve().then(() => { try { fn(); } catch {} }); }, 'queueMicrotask');

  // ---- 编码 ----
  const btoaShim = native((s) => Buffer.from(String(s), 'latin1').toString('base64'), 'btoa');
  const atobShim = native((s) => Buffer.from(String(s), 'base64').toString('latin1'), 'atob');

  // ---- 网络：XHR 背后接 fetchImpl ----
  function recordOutbound(method, u, body, headers) {
    const rec = { method, url: String(u), body: body == null ? null : String(body), headers: headers || {} };
    outbound.push(rec);
    if (onOutbound) { try { onOutbound(rec); } catch {} }
    return rec;
  }
  class XMLHttpRequestShim {
    constructor() {
      this.readyState = 0; this.status = 0; this.statusText = ''; this.responseText = ''; this.response = '';
      this.responseType = ''; this.timeout = 0; this.withCredentials = false;
      this.onreadystatechange = null; this.onload = null; this.onerror = null; this.ontimeout = null; this.onabort = null;
      this._method = 'GET'; this._url = ''; this._headers = {}; this._aborted = false; this._timer = null;
      this.upload = { addEventListener: native(noop, 'addEventListener'), removeEventListener: native(noop, 'removeEventListener') };
    }
    open(method, u) { this._method = String(method || 'GET').toUpperCase(); this._url = String(u); this.readyState = 1; }
    setRequestHeader(k, v) { this._headers[String(k)] = String(v); }
    getResponseHeader(k) { const kk = Object.keys(this._headers).find((x) => x.toLowerCase() === String(k).toLowerCase()); return kk ? this._headers[kk] : null; }
    getAllResponseHeaders() { return ''; }
    overrideMimeType() {}
    abort() { this._aborted = true; if (this._timer) globalThis.clearTimeout(this._timer); this.readyState = 0; if (this.onabort) this.onabort(); }
    send(body) {
      const rec = recordOutbound(this._method, this._url, body, { ...this._headers });
      const headers = { ...this._headers };
      const init = { method: this._method, headers, body: body == null ? undefined : body, credentials: this.withCredentials ? 'include' : 'omit' };
      let settled = false;
      const finishTimeout = () => { if (settled) return; settled = true; this.readyState = 4; this.status = 0; if (this.ontimeout) this.ontimeout(new Error('Request timeout.')); if (this.onreadystatechange) this.onreadystatechange(); };
      if (this.timeout && this.timeout >= 0) this._timer = globalThis.setTimeout(finishTimeout, this.timeout);
      Promise.resolve()
        .then(() => fetchImpl(this._url, init))
        .then(async (res) => {
          if (settled || this._aborted) return;
          settled = true; if (this._timer) globalThis.clearTimeout(this._timer);
          const text = res && typeof res.text === 'function' ? await res.text() : (res && res.body != null ? String(res.body) : '');
          this.status = res && res.status != null ? res.status : 200;
          this.statusText = (res && res.statusText) || '';
          this.responseText = text; this.response = text; this.readyState = 4;
          this._respHeaders = (res && res.headers) || {};
          if (this.onreadystatechange) this.onreadystatechange();
          if (this.onload) this.onload();
        })
        .catch((err) => {
          if (settled || this._aborted) return;
          settled = true; if (this._timer) globalThis.clearTimeout(this._timer);
          this.readyState = 4; this.status = 0;
          if (this.onerror) this.onerror(err);
          if (this.onreadystatechange) this.onreadystatechange();
        });
    }
    addEventListener(type, fn) { const k = 'on' + type; if (typeof this[k] === 'function' || this[k] === null) this[k] = fn; }
    removeEventListener(type) { const k = 'on' + type; this[k] = null; }
  }
  native(XMLHttpRequestShim.prototype.open, 'open');
  native(XMLHttpRequestShim.prototype.send, 'send');
  native(XMLHttpRequestShim.prototype.setRequestHeader, 'setRequestHeader');
  native(XMLHttpRequestShim.prototype.abort, 'abort');
  native(XMLHttpRequestShim.prototype.getResponseHeader, 'getResponseHeader');
  native(XMLHttpRequestShim.prototype.getAllResponseHeaders, 'getAllResponseHeaders');
  XMLHttpRequestShim.UNSENT = 0; XMLHttpRequestShim.OPENED = 1; XMLHttpRequestShim.HEADERS_RECEIVED = 2; XMLHttpRequestShim.LOADING = 3; XMLHttpRequestShim.DONE = 4;

  const fetchShim = native((u, init) => { recordOutbound((init && init.method) || 'GET', u, init && init.body, (init && init.headers) || {}); return Promise.resolve(fetchImpl(u, init)); }, 'fetch');

  // ---- crypto ----
  const crypto = {
    getRandomValues: native((arr) => { const b = webcrypto.getRandomValues(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength)); arr.set(b); return arr; }, 'getRandomValues'),
    randomUUID: native(() => webcrypto.randomUUID(), 'randomUUID'),
    subtle: webcrypto.subtle,
  };

  // ---- 杂项桩 ----
  const matchMedia = native((q) => ({ matches: false, media: String(q), onchange: null, addEventListener: native(noop, 'addEventListener'), removeEventListener: native(noop, 'removeEventListener'), addListener: native(noop, 'addListener'), removeListener: native(noop, 'removeListener') }), 'matchMedia');
  const getComputedStyle = native(() => ({ getPropertyValue: () => '', display: 'block', length: 0 }), 'getComputedStyle');
  class EventShim { constructor(type, init) { this.type = type; this.bubbles = !!(init && init.bubbles); this.cancelable = !!(init && init.cancelable); this.defaultPrevented = false; this.isTrusted = false; this.target = null; this.currentTarget = null; this.timeStamp = Date.now(); } preventDefault() { this.defaultPrevented = true; } stopPropagation() {} stopImmediatePropagation() {} }
  class CustomEventShim extends EventShim { constructor(type, init) { super(type, init); this.detail = init ? init.detail : null; } }
  class MessageChannelShim { constructor() { this.port1 = { postMessage: native(noop, 'postMessage'), close: native(noop, 'close'), addEventListener: native(noop, 'addEventListener'), removeEventListener: native(noop, 'removeEventListener'), start: native(noop, 'start') }; this.port2 = { postMessage: native(noop, 'postMessage'), close: native(noop, 'close'), addEventListener: native(noop, 'addEventListener'), removeEventListener: native(noop, 'removeEventListener'), start: native(noop, 'start') }; } }
  const consoleShim = { log: noop, info: noop, warn: noop, error: noop, debug: noop, trace: noop, dir: noop, table: noop, time: noop, timeEnd: noop, group: noop, groupEnd: noop, assert: noop, count: noop, clear: noop };
  function BlobShim(parts, options) { this.parts = parts || []; this.type = (options && options.type) || ''; this.size = this.parts.reduce((n, p) => n + (p && p.length ? p.length : 0), 0); }
  BlobShim.prototype.slice = native(function () { return new BlobShim([], {}); }, 'slice');
  const URLShim = URL;
  const ImageShim = native(function Image() { this.width = 0; this.height = 0; this.src = ''; this.onload = null; this.onerror = null; }, 'Image');
  const WorkerShim = native(function Worker() { this.postMessage = native(noop, 'postMessage'); this.terminate = native(noop, 'terminate'); this.addEventListener = native(noop, 'addEventListener'); this.removeEventListener = native(noop, 'removeEventListener'); }, 'Worker');
  const WebSocketShim = native(function WebSocket() { this.readyState = 3; this.send = native(noop, 'send'); this.close = native(noop, 'close'); this.addEventListener = native(noop, 'addEventListener'); this.removeEventListener = native(noop, 'removeEventListener'); }, 'WebSocket');
  WebSocketShim.CONNECTING = 0; WebSocketShim.OPEN = 1; WebSocketShim.CLOSING = 2; WebSocketShim.CLOSED = 3;
  const NotificationShim = native(function Notification() {}, 'Notification');
  NotificationShim.permission = 'denied'; NotificationShim.requestPermission = native(() => Promise.resolve('denied'), 'requestPermission');
  const MutationObserverShim = native(function MutationObserver() { this.observe = native(noop, 'observe'); this.disconnect = native(noop, 'disconnect'); this.takeRecords = native(() => [], 'takeRecords'); }, 'MutationObserver');
  const IntersectionObserverShim = native(function IntersectionObserver() { this.observe = native(noop, 'observe'); this.disconnect = native(noop, 'disconnect'); this.unobserve = native(noop, 'unobserve'); }, 'IntersectionObserver');
  const ResizeObserverShim = native(function ResizeObserver() { this.observe = native(noop, 'observe'); this.disconnect = native(noop, 'disconnect'); this.unobserve = native(noop, 'unobserve'); }, 'ResizeObserver');
  const FileReaderShim = native(function FileReader() { this.readyState = 0; this.result = null; this.readAsText = native(noop, 'readAsText'); this.readAsDataURL = native(noop, 'readAsDataURL'); this.readAsArrayBuffer = native(noop, 'readAsArrayBuffer'); this.abort = native(noop, 'abort'); this.addEventListener = native(noop, 'addEventListener'); this.removeEventListener = native(noop, 'removeEventListener'); }, 'FileReader');
  const DOMParserShim = native(function DOMParser() { this.parseFromString = native(() => document, 'parseFromString'); }, 'DOMParser');
  const AbortControllerShim = globalThis.AbortController;
  const TextEncoderShim = globalThis.TextEncoder;
  const TextDecoderShim = globalThis.TextDecoder;
  const WebGLRenderingContextShim = native(function WebGLRenderingContext() {}, 'WebGLRenderingContext');
  const WebGL2RenderingContextShim = native(function WebGL2RenderingContext() {}, 'WebGL2RenderingContext');
  WebGLRenderingContextShim.prototype.getParameter = native(function getParameter() {}, 'getParameter');
  WebGL2RenderingContextShim.prototype.getParameter = native(function getParameter() {}, 'getParameter');
  const CanvasRenderingContext2DShim = native(function CanvasRenderingContext2D() {}, 'CanvasRenderingContext2D');
  const HTMLCanvasElementShim = native(function HTMLCanvasElement() {}, 'HTMLCanvasElement');
  HTMLCanvasElementShim.prototype.getContext = native(function getContext() {}, 'getContext');
  HTMLCanvasElementShim.prototype.toDataURL = native(function toDataURL() {}, 'toDataURL');

  // ---- DOM/浏览器构造器（SDK 指纹读 a0.Document.prototype / a0.Element.prototype 等，docs §4）----
  function ctor(name, protoMethods = {}) {
    const C = native(function () {}, name);
    const proto = {};
    for (const [k, v] of Object.entries(protoMethods)) proto[k] = native(typeof v === 'function' ? v : function () {}, k);
    proto.constructor = C;
    C.prototype = proto;
    return C;
  }
  const NodeShim = ctor('Node', { appendChild: noop, removeChild: noop, cloneNode: noop, contains: () => false });
  const ElementShim = ctor('Element', { scrollIntoViewIfNeeded: noop, scrollIntoView: noop, getBoundingClientRect: () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 }), setAttribute: noop, getAttribute: () => null, removeAttribute: noop, hasAttribute: () => false, querySelector: () => null, querySelectorAll: () => [], closest: () => null, attachShadow: () => ({}) });
  const HTMLElementShim = ctor('HTMLElement', { focus: noop, blur: noop, click: noop });
  const HTMLSpanElementShim = ctor('HTMLSpanElement', {});
  const HTMLIFrameElementShim = ctor('HTMLIFrameElement', {});
  const HTMLVideoElementShim = ctor('HTMLVideoElement', { canPlayType: () => '' });
  const DocumentShim = ctor('Document', { createElement: (t) => makeElement(t, document), createElementNS: (ns, t) => makeElement(t, document), createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }), getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener: noop, removeEventListener: noop });
  const WindowShim = ctor('Window', { addEventListener: noop, removeEventListener: noop, dispatchEvent: () => true, setTimeout: setTimeoutShim, clearTimeout: clearTimeoutShim, setInterval: setIntervalShim, clearInterval: clearIntervalShim, fetch: fetchShim, btoa: btoaShim, atob: atobShim, matchMedia, getComputedStyle, requestAnimationFrame, cancelAnimationFrame });
  const NavigatorShim = ctor('Navigator', { javaEnabled: () => false, sendBeacon: () => true, vibrate: () => false, getGamepads: () => [] });
  const ScreenShim = ctor('Screen', {});
  const HistoryShim = ctor('History', { pushState: noop, replaceState: noop, go: noop, back: noop, forward: noop });
  const LocationShim = ctor('Location', { assign: noop, replace: noop, reload: noop });
  const PerformanceShim = ctor('Performance', { now: () => Date.now() - perfEpoch, mark: noop, measure: noop, getEntries: () => [], getEntriesByType: () => [], getEntriesByName: () => [] });
  const StorageShim = ctor('Storage', { getItem: () => null, setItem: noop, removeItem: noop, clear: noop, key: () => null });
  const PermissionsShim = ctor('Permissions', { query: () => Promise.resolve({ state: 'prompt' }) });
  const PermissionStatusShim = ctor('PermissionStatus', {});
  const PluginArrayShim = ctor('PluginArray', { item: () => null, namedItem: () => null, refresh: noop });
  const MimeTypeArrayShim = ctor('MimeTypeArray', { item: () => null, namedItem: () => null });
  const NavigatorUADataShim = ctor('NavigatorUAData', { getHighEntropyValues: () => Promise.resolve({}), toJSON: () => ({}) });
  const OffscreenCanvasShim = ctor('OffscreenCanvas', { getContext: () => makeWebGL({ width: 1, height: 1 }), convertToBlob: () => Promise.resolve(new BlobShim([], {})) });
  const FontFaceShim = ctor('FontFace', { load: () => Promise.resolve() });
  const CSSShim = { supports: native(() => false, 'supports') };
  const AudioContextShim = native(function AudioContext() { this.createOscillator = native(() => ({ connect: native(noop, 'connect'), start: native(noop, 'start'), stop: native(noop, 'stop'), frequency: { value: 440 } }), 'createOscillator'); this.createDynamicsCompressor = native(() => ({ connect: native(noop, 'connect'), threshold: { value: -24 }, knee: { value: 30 }, ratio: { value: 12 }, attack: { value: 0.003 }, release: { value: 0.25 } }), 'createDynamicsCompressor'); this.createAnalyser = native(() => ({ connect: native(noop, 'connect'), frequencyBinCount: 1024, getFloatFrequencyData: native(noop, 'getFloatFrequencyData') }), 'createAnalyser'); this.destination = {}; this.sampleRate = 44100; this.close = native(() => Promise.resolve(), 'close'); }, 'AudioContext');
  const RTCPeerConnectionShim = native(function RTCPeerConnection() { this.createDataChannel = native(() => ({}), 'createDataChannel'); this.createOffer = native(() => Promise.resolve({ sdp: '' }), 'createOffer'); this.setLocalDescription = native(() => Promise.resolve(), 'setLocalDescription'); this.close = native(noop, 'close'); this.addEventListener = native(noop, 'addEventListener'); this.removeEventListener = native(noop, 'removeEventListener'); this.localDescription = null; }, 'RTCPeerConnection');
  const DeviceMotionEventShim = native(function DeviceMotionEvent() {}, 'DeviceMotionEvent');
  const MouseEventShim = native(function MouseEvent() {}, 'MouseEvent');
  const KeyboardEventShim = native(function KeyboardEvent() {}, 'KeyboardEvent');
  const TouchEventShim = native(function TouchEvent() {}, 'TouchEvent');
  const PointerEventShim = native(function PointerEvent() {}, 'PointerEvent');
  const UIEventShim = native(function UIEvent() {}, 'UIEvent');
  const FocusEventShim = native(function FocusEvent() {}, 'FocusEvent');
  const WheelEventShim = native(function WheelEvent() {}, 'WheelEvent');
  const InputEventShim = native(function InputEvent() {}, 'InputEvent');
  const ProgressEventShim = native(function ProgressEvent() {}, 'ProgressEvent');
  const ErrorEventShim = native(function ErrorEvent() {}, 'ErrorEvent');
  const IDBKeyRangeShim = { only: native((v) => ({ lower: v, upper: v }), 'only'), bound: native((l, u) => ({ lower: l, upper: u }), 'bound') };
  const IDBTransactionShim = native(function IDBTransaction() {}, 'IDBTransaction');

  // ---- 装配 sandbox（window === globalThis）----
  const env = {
    // 自引用
    window: null, self: null, top: null, parent: null, globalThis: null, frames: null,
    name: '', status: '', defaultStatus: '', closed: false, length: 0, frameElement: null, opener: null,
    origin: location.origin, isSecureContext: false, crossOriginIsolated: false,
    navigator, clientInformation: navigator, screen, location, history, performance, crypto,
    localStorage, sessionStorage, document, console: consoleShim,
    innerWidth: 1920, innerHeight: 1040, outerWidth: 1920, outerHeight: 1040,
    screenX: 0, screenY: 0, screenLeft: 0, screenTop: 0, pageXOffset: 0, pageYOffset: 0,
    scrollX: 0, scrollY: 0, devicePixelRatio: 1, visualViewport: { width: 1920, height: 1040, offsetLeft: 0, offsetTop: 0, scale: 1, addEventListener: native(noop, 'addEventListener'), removeEventListener: native(noop, 'removeEventListener') },
    setTimeout: setTimeoutShim, clearTimeout: clearTimeoutShim, setInterval: setIntervalShim, clearInterval: clearIntervalShim,
    requestAnimationFrame, cancelAnimationFrame, requestIdleCallback, cancelIdleCallback, queueMicrotask: queueMicrotaskShim,
    btoa: btoaShim, atob: atobShim, fetch: fetchShim, XMLHttpRequest: XMLHttpRequestShim,
    Event: EventShim, CustomEvent: CustomEventShim, MessageChannel: MessageChannelShim,
    Blob: BlobShim, URL: URLShim, Image: ImageShim, Worker: WorkerShim, WebSocket: WebSocketShim,
    Notification: NotificationShim, MutationObserver: MutationObserverShim, IntersectionObserver: IntersectionObserverShim,
    ResizeObserver: ResizeObserverShim, FileReader: FileReaderShim, DOMParser: DOMParserShim,
    AbortController: AbortControllerShim, AbortSignal: globalThis.AbortSignal,
    TextEncoder: TextEncoderShim, TextDecoder: TextDecoderShim,
    WebGLRenderingContext: WebGLRenderingContextShim, WebGL2RenderingContext: WebGL2RenderingContextShim,
    CanvasRenderingContext2D: CanvasRenderingContext2DShim, HTMLCanvasElement: HTMLCanvasElementShim,
    Node: NodeShim, Element: ElementShim, HTMLElement: HTMLElementShim, HTMLSpanElement: HTMLSpanElementShim,
    HTMLIFrameElement: HTMLIFrameElementShim, HTMLVideoElement: HTMLVideoElementShim,
    Document: DocumentShim, Window: WindowShim, Navigator: NavigatorShim, Screen: ScreenShim,
    History: HistoryShim, Location: LocationShim, Performance: PerformanceShim, Storage: StorageShim,
    Permissions: PermissionsShim, PermissionStatus: PermissionStatusShim,
    PluginArray: PluginArrayShim, MimeTypeArray: MimeTypeArrayShim, NavigatorUAData: NavigatorUADataShim,
    OffscreenCanvas: OffscreenCanvasShim, FontFace: FontFaceShim, CSS: CSSShim,
    AudioContext: AudioContextShim, webkitAudioContext: AudioContextShim, OfflineAudioContext: AudioContextShim,
    RTCPeerConnection: RTCPeerConnectionShim, webkitRTCPeerConnection: RTCPeerConnectionShim,
    DeviceMotionEvent: DeviceMotionEventShim, MouseEvent: MouseEventShim, KeyboardEvent: KeyboardEventShim,
    TouchEvent: TouchEventShim, PointerEvent: PointerEventShim, UIEvent: UIEventShim, FocusEvent: FocusEventShim,
    WheelEvent: WheelEventShim, InputEvent: InputEventShim, ProgressEvent: ProgressEventShim, ErrorEvent: ErrorEventShim,
    IDBKeyRange: IDBKeyRangeShim, IDBTransaction: IDBTransactionShim,
    matchMedia, getComputedStyle,
    addEventListener, removeEventListener, dispatchEvent,
    alert: native(noop, 'alert'), confirm: native(() => false, 'confirm'), prompt: native(() => null, 'prompt'),
    open: native(() => null, 'open'), close: native(noop, 'close'), focus: native(noop, 'focus'), blur: native(noop, 'blur'),
    print: native(noop, 'print'), stop: native(noop, 'stop'), find: native(() => false, 'find'),
    moveTo: native(noop, 'moveTo'), moveBy: native(noop, 'moveBy'), resizeTo: native(noop, 'resizeTo'), resizeBy: native(noop, 'resizeBy'),
    scrollTo: native(noop, 'scrollTo'), scrollBy: native(noop, 'scrollBy'), scroll: native(noop, 'scroll'),
    postMessage: native(noop, 'postMessage'), structuredClone: globalThis.structuredClone,
    chrome: { runtime: {}, loadTimes: native(() => ({}), 'loadTimes'), csi: native(() => ({}), 'csi') },
    external: { AddSearchProvider: native(noop, 'AddSearchProvider'), IsSearchProviderInstalled: native(noop, 'IsSearchProviderInstalled') },
    caches: undefined, indexedDB: undefined, openDatabase: undefined,
    speechSynthesis: { getVoices: native(() => [], 'getVoices'), speak: native(noop, 'speak'), cancel: native(noop, 'cancel'), addEventListener: native(noop, 'addEventListener'), removeEventListener: native(noop, 'removeEventListener') },
    devicePixelRatio: 1, ontouchstart: undefined,
    // 明确不提供：Buffer / process / require / Deno / global / setImmediate（反 bot）
  };
  env.window = env; env.self = env; env.top = env; env.parent = env; env.globalThis = env; env.frames = env;
  document.defaultView = env;
  // 构造器身份（SDK 指纹查 a0.constructor.name==='Window'、span.constructor.name==='HTMLSpanElement'）
  env.constructor = WindowShim;
  document.constructor = DocumentShim;
  navigator.constructor = NavigatorShim;
  screen.constructor = ScreenShim;
  history.constructor = HistoryShim;
  location.constructor = LocationShim;
  performance.constructor = PerformanceShim;
  localStorage.constructor = StorageShim;
  sessionStorage.constructor = StorageShim;
  const tagCtor = { span: HTMLSpanElementShim, iframe: HTMLIFrameElementShim, video: HTMLVideoElementShim, canvas: HTMLCanvasElementShim, div: HTMLElementShim, a: HTMLElementShim, script: HTMLElementShim };
  // iframe contentWindow.navigator 与父一致（docs §4 Lu）+ 元素构造器身份
  const origCreateElement = document.createElement;
  document.createElement = native((tag) => {
    const el = origCreateElement(tag);
    const lower = String(tag).toLowerCase();
    el.constructor = tagCtor[lower] || HTMLElementShim;
    if (lower === 'iframe') {
      el.contentWindow = { navigator, location, document, screen, localStorage, sessionStorage, performance, crypto, addEventListener: native(noop, 'addEventListener'), removeEventListener: native(noop, 'removeEventListener'), postMessage: native(noop, 'postMessage') };
      el.contentWindow.constructor = WindowShim;
      el.lt = true;
    }
    return el;
  }, 'createElement');

  // ---- Function.prototype.toString 原生形覆写（在 vm 内执行，见 sdk-loader）----
  function installNativeToString(contextGlobal) {
    const FP = contextGlobal.Function.prototype;
    const orig = FP.toString;
    const fake = function toString() {
      // this 是被调用函数
      if (this === fake) return 'function toString() { [native code] }';
      if (this && this.__shimNative) return 'function ' + (this.name || '') + '() { [native code] }';
      try { return orig.call(this); } catch { return 'function ' + (this && this.name ? this.name : '') + '() { [native code] }'; }
    };
    fake.__shimNative = true;
    Object.defineProperty(fake, 'name', { value: 'toString', configurable: true });
    FP.toString = fake;
    // 让 fake.toString 自身也原生形
    fake.toString = fake;
  }

  function dispose() {
    disposed = true;
    for (const h of timers) { try { globalThis.clearTimeout(h.id); } catch {} }
    for (const h of intervals) { try { globalThis.clearInterval(h.id); } catch {} }
    timers.clear(); intervals.clear();
  }

  return { env, location, navigator, document, localStorage, sessionStorage, outbound, dispose, installNativeToString, recordOutbound };
}