// decode-tool.mjs —— 分析工具（不是运行时依赖）
// 把 vendor/banti/banti_<hash>.js 的「CJK 映射字符串表」解开，产出可读分析副本。
// 原始文件一个字节都不改；本工具只读原件、写派生副本到 vendor/banti/derived/。
//
// 原件结构（两个文件同构，仅字符串表旋转次数与标识符名不同）：
//   (function(){(function _XXXX(){var a=function(c,d){...CJK解码器...}(this,'<ENCODED>');
//     (function(e,f){...while(--h){e.push(e.shift())}...}(a,0xaa));   // 字符串表旋转
//     var b=function(d,e){d=d-0x0;var f=a[d];return f;};              // b(N) = 表[N]
//     !function(){'use strict'; var a0=b(0)!=typeof window?window:globalThis, ...主体... }();
//   })();function $YYYY(){return NNNNNN}})()
//
// 解码器算法（原件偏移 0..1021，两文件逐字相同）：
//   D = String.fromCharCode([39,34,37,96,120,64,97..104,110,109,111,112,65..72,48..57])
//     = ' " % ` x @ a b c d e f g h n m o p A B C D E F G H 0..9
//   G = String.fromCharCode([22589,23323,24415,...]) 35 个 CJK 键，H[G[i]]=D[i]
//   E = String.fromCharCode([28782,27702,26416,25167,24183]) 5 个分隔符（湮氶朰扏幷）
//   编码串逐字符过 H 映射 → 按 E 分隔 → 每段 decodeURIComponent → 字符串表数组
//
// 用法：node src/risk/sdk/decode-tool.mjs [outfile-dir]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const outDir = process.argv[2] || join(repoRoot, 'vendor/banti/derived');

const D_CODES = [39, 34, 37, 96, 120, 64, 97, 98, 99, 100, 101, 102, 103, 104, 110, 109, 111, 112, 65, 66, 67, 68, 69, 70, 71, 72, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57];
const G_CODES = [22589, 23323, 24415, 22257, 22688, 23221, 24306, 23595, 22984, 22212, 21594, 23090, 24009, 21272, 29368, 29532, 29459, 29530, 25174, 25547, 25690, 27547, 27210, 29193, 23349, 23582, 24146, 24500, 25148, 27441, 28788, 25676, 27673, 26925, 25249, 24430];
const E_CODES = [28782, 27702, 26416, 25167, 24183];

const H = new Map();
for (let i = 0; i < D_CODES.length; i++) H.set(String.fromCharCode(G_CODES[i]), String.fromCharCode(D_CODES[i]));
const SEP = new Set(E_CODES.map((c) => String.fromCharCode(c)));

function decodeTable(encoded) {
  let mapped = '';
  for (const ch of encoded) mapped += H.get(ch) ?? ch;
  const parts = [];
  let cur = '';
  for (const ch of mapped) {
    if (SEP.has(ch)) { parts.push(cur); cur = ''; } else cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => decodeURIComponent(p));
}

export function analyze(file) {
  const src = readFileSync(file, 'utf8');
  const callAt = src.indexOf("}(this,'");
  if (callAt < 0) throw new Error('decoder call not found: ' + file);
  const start = callAt + 8;
  let end = start;
  while (end < src.length) {
    if (src[end] === '\\') { end += 2; continue; }
    if (src[end] === "'") break;
    end++;
  }
  const encoded = src.slice(start, end);
  const table = decodeTable(encoded);
  // 旋转：原件 (function(e,f){var g=function(h){while(--h){e.push(e.shift())}};g(++f)}(a,K))
  const rotMatch = src.slice(end, end + 400).match(/\}\(a,\s*(0x[0-9a-f]+|\d+)\)\)/);
  if (!rotMatch) throw new Error('rotation call not found');
  const rot = parseInt(rotMatch[1], 16) + 1;
  let h = rot;
  while (--h) table.push(table.shift());
  // b(N) 查表函数名（var b=function(d,e){d=d-0x0;var f=a[d];return f;}）
  const bMatch = src.slice(end, end + 600).match(/var\s+([A-Za-z_$][\w$]*)\s*=\s*function\s*\(\s*d\s*,\s*e\s*\)\s*\{\s*d\s*=\s*d\s*-\s*0x0/);
  const bName = bMatch ? bMatch[1] : 'b';
  // 主体 = 编码串之后的全部代码；把 bName(0x..) / bName(N) 替换为字符串字面量
  let body = src.slice(end);
  const re = new RegExp('\\b' + bName + '\\((0x[0-9a-fA-F]+|\\d+)\\)', 'g');
  let missing = 0;
  body = body.replace(re, (m, num) => {
    const idx = parseInt(num, num.startsWith('0x') ? 16 : 10);
    const v = table[idx];
    if (typeof v !== 'string') { missing++; return m; }
    return JSON.stringify(v);
  });
  return { src, table, body, bName, rot, encodedLen: encoded.length, callAt, end, missing };
}

const files = ['banti_500d9b9f70.js', 'banti_5509821d85.js'];
mkdirSync(outDir, { recursive: true });
for (const f of files) {
  const r = analyze(join(repoRoot, 'vendor/banti', f));
  const out = join(outDir, f.replace(/\.js$/, '.decoded.js'));
  writeFileSync(out, '// derived analysis copy of vendor/banti/' + f + ' (string table inlined; NOT for runtime)\n' + r.body);
  const tableOut = join(outDir, f.replace(/\.js$/, '.strings.json'));
  writeFileSync(tableOut, JSON.stringify(r.table, null, 0));
  console.log(f, '=> table', r.table.length, 'entries, rot', r.rot, 'bName', r.bName, 'missing', r.missing, 'b(0)=', JSON.stringify(r.table[0]));
  console.log('  wrote', out);
}