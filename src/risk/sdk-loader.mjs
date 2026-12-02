// sdk-loader.mjs —— 在 Node vm 里原样加载官方 banti SDK 原件，返回 window.Banti。
// 不改 SDK 一字节；只注入 shim 环境。依据 docs/risk-analysis.md §2/§6。
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { createBrowserShim } from './shim.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, '../..');
export const VENDOR_DIR = join(REPO_ROOT, 'vendor/banti');
export const SAK_MAIN = '500d9b9f70';
export const SAK_SECOND = '5509821d85';

export function sdkPathFor(sak = SAK_MAIN) {
  return join(VENDOR_DIR, `banti_${sak}.js`);
}

// 加载一个 banti 原件到独立 vm 上下文。
// 返回 { Banti, shim, context, env }。Banti = window.Banti（create/Banti/getInstanceBySak…）。
export function loadBantiSdk(opts = {}) {
  const { sak = SAK_MAIN, sdkPath = sdkPathFor(sak), shimOpts = {}, loadTimeoutMs = 10000 } = opts;
  const shim = createBrowserShim(shimOpts);
  const context = vm.createContext(shim.env, {
    name: `banti-${sak}`,
    codeGeneration: { strings: true, wasm: false },
  });
  // 在 vm 内覆写 Function.prototype.toString（兜底；桩函数已各自带 own toString）。
  vm.runInContext(
    '(function(){var FP=Function.prototype;var orig=FP.toString;var fake=function toString(){if(this===fake)return "function toString() { [native code] }";if(this&&this.__shimNative)return "function "+(this.name||"")+"() { [native code] }";try{return orig.call(this);}catch(e){return "function "+(this&&this.name?this.name:"")+"() { [native code] }";}};fake.__shimNative=true;fake.toString=fake;FP.toString=fake;})();',
    context,
    { filename: 'shim-native-tostring.js' }
  );
  const code = readFileSync(sdkPath, 'utf8');
  vm.runInContext(code, context, { filename: sdkPath, timeout: loadTimeoutMs });
  const Banti = shim.env.Banti;
  if (!Banti || typeof Banti.create !== 'function') {
    shim.dispose();
    throw new Error(`banti SDK loaded but window.Banti.create missing (sak=${sak})`);
  }
  return { Banti, shim, context, env: shim.env, sak };
}

// 创建 Banti 实例（绕过 Paris 加载器，直接 window.Banti.create）。
// opts 透传给 SDK 构造器：{ sak, subid, aid, c, reportTimeout, hgzAsTimeout, getotTimeout, sofireMode, autoInit, bantiOrigin, ... }
export function createBantiInstance(loaded, opts = {}) {
  const { Banti, shim } = loaded;
  const instance = Banti.create({ sak: loaded.sak, ...opts });
  return { instance, shim, Banti };
}