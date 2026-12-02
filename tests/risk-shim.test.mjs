// tests/risk-shim.test.mjs —— shim 环境完整性（docs/risk-analysis.md §4/§6）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createBrowserShim } from '../src/risk/shim.mjs';
import { makeMockFetch } from '../src/risk/sdk/mock.mjs';

function ctx(shim) {
  const context = vm.createContext(shim.env, { codeGeneration: { strings: true, wasm: false } });
  return context;
}

test('shim: window === globalThis 自引用，且无 Node 全局泄漏', () => {
  const shim = createBrowserShim({ fetchImpl: makeMockFetch() });
  const c = ctx(shim);
  assert.equal(vm.runInContext('window === globalThis', c), true);
  assert.equal(vm.runInContext('window === self && self === top && top === parent', c), true);
  // 反 bot：SDK 检测 'Buffer' in window / typeof process / typeof Deno（docs §4）
  assert.equal(vm.runInContext("'Buffer' in window", c), false);
  assert.equal(vm.runInContext("typeof process", c), 'undefined');
  assert.equal(vm.runInContext("typeof require", c), 'undefined');
  assert.equal(vm.runInContext("typeof Deno", c), 'undefined');
  assert.equal(vm.runInContext("typeof global", c), 'undefined');
  assert.equal(vm.runInContext("navigator.webdriver", c), false);
  shim.dispose();
});

test('shim: localStorage 真能用（SDK or 门禁）', () => {
  const shim = createBrowserShim({ fetchImpl: makeMockFetch() });
  const c = ctx(shim);
  assert.equal(vm.runInContext("(function(){try{localStorage.setItem('BANTI_TEST','v');var x=localStorage.getItem('BANTI_TEST');localStorage.removeItem('BANTI_TEST');return x==='v'&&localStorage.getItem('BANTI_TEST')===null;}catch(e){return 'throw:'+e.message}})()", c), true);
  shim.dispose();
});

test('shim: 原生形 toString 过 Fi/Di 双重检测', () => {
  const shim = createBrowserShim({ fetchImpl: makeMockFetch() });
  const c = ctx(shim);
  // Fi(name) 正则：^\n?function <name>\(\) \{\n?\s+\[native code\]\s+\n?\}\n?$
  const re = (name) => new RegExp('^\\n?function ' + name + '\\(\\) \\{\\n?\\s+\\[native code\\]\\s+\\n?\\}\\n?$');
  const getParamToString = vm.runInContext("document.createElement('canvas').getContext('webgl').getParameter.toString()", c);
  assert.ok(re('getparameter').test(getParamToString.toLowerCase()), 'getParameter.toString 原生形: ' + getParamToString);
  // fn.toString.toString() 亦原生形
  const tt = vm.runInContext("document.createElement('canvas').getContext('webgl').getParameter.toString.toString()", c);
  assert.ok(re('tostring').test(tt.toLowerCase()), 'toString.toString 原生形: ' + tt);
  shim.dispose();
});

test('shim: 关键浏览器构造器与原型齐备', () => {
  const shim = createBrowserShim({ fetchImpl: makeMockFetch() });
  const c = ctx(shim);
  for (const name of ['Window', 'Document', 'Element', 'Node', 'HTMLElement', 'Navigator', 'Screen', 'HTMLCanvasElement', 'CanvasRenderingContext2D', 'WebGLRenderingContext', 'HTMLSpanElement', 'HTMLIFrameElement', 'OffscreenCanvas', 'NavigatorUAData', 'Permissions', 'PluginArray', 'MimeTypeArray']) {
    assert.equal(vm.runInContext(`typeof ${name}`, c), 'function', name + ' 应为构造器');
    assert.ok(vm.runInContext(`${name}.prototype != null`, c), name + '.prototype 存在');
  }
  assert.equal(vm.runInContext("window.constructor.name", c), 'Window');
  assert.equal(vm.runInContext("document.createElement('span').constructor.name", c), 'HTMLSpanElement');
  assert.equal(vm.runInContext("Document.prototype.createElement != null", c), true);
  assert.equal(vm.runInContext("Element.prototype.scrollIntoViewIfNeeded != null", c), true);
  shim.dispose();
});

test('shim: canvas 2d / webgl 桩不抛且覆盖指纹面', () => {
  const shim = createBrowserShim({ fetchImpl: makeMockFetch() });
  const c = ctx(shim);
  const r = vm.runInContext(`(function(){
    var cv=document.createElement('canvas');cv.width=2000;cv.height=200;
    var g=cv.getContext('2d');
    g.rect(0,0,10,10);g.isPointInPath(5,5,'evenodd');g.textBaseline='alphabetic';g.fillStyle='#f60';
    g.fillRect(125,1,62,20);g.font='11pt Arial';g.fillText('antifraud',2,15);
    g.globalCompositeOperation='multiply';g.beginPath();g.arc(50,50,50,0,2*Math.PI,true);g.closePath();g.fill('evenodd');
    var fp=cv.toDataURL();
    var gl=cv.getContext('webgl');
    var v=gl.getParameter(gl.VENDOR);var ext=gl.getExtension('WEBGL_debug_renderer_info');var se=gl.getSupportedExtensions();
    return typeof fp==='string'&&fp.indexOf('data:image')===0&&typeof v==='string'&&Array.isArray(se);
  })()`, c);
  assert.equal(r, true);
  shim.dispose();
});

test('shim: XMLHttpRequest 背后接 fetchImpl（SDK 出站可拦截）', async () => {
  const fetchImpl = makeMockFetch();
  const shim = createBrowserShim({ fetchImpl });
  const c = ctx(shim);
  const body = await new Promise((resolve) => {
    shim.env.__resolve = resolve;
    vm.runInContext(`(function(){
      var x=new XMLHttpRequest();
      x.open('POST','https://banti.baidu.com/dr?&_o=file%3A%2F%2F',true);
      x.setRequestHeader('Content-Type','text/plain;charset=UTF-8');
      x.withCredentials=true;
      x.onreadystatechange=function(){if(x.readyState===4)__resolve({status:x.status,text:x.responseText});};
      x.send(JSON.stringify({d:'blob'}));
    })()`, c);
  });
  assert.equal(body.status, 200);
  assert.ok(body.text.includes('htj'));
  assert.ok(fetchImpl.calls.some((r) => r.url.includes('banti.baidu.com/dr') && r.method === 'POST'));
  shim.dispose();
});

test('shim: dispose 清理定时器（不阻塞进程退出）', () => {
  const shim = createBrowserShim({ fetchImpl: makeMockFetch() });
  const c = ctx(shim);
  vm.runInContext("setInterval(function(){},500); setTimeout(function(){},100000);", c);
  shim.dispose();
  // dispose 后定时器集合清空（间接：再 dispose 不抛）
  assert.doesNotThrow(() => shim.dispose());
});