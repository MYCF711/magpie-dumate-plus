// probe.mjs —— 分析辅助：在解码副本里定位标识符偏移并打印上下文
import { readFileSync } from 'node:fs';
const file = process.argv[2];
const s = readFileSync(file, 'utf8');
const pats = process.argv.slice(3);
for (const pat of pats) {
  const [name, ctxRaw] = pat.split('::');
  const ctx = ctxRaw ? parseInt(ctxRaw) : 0;
  let i = -1, n = 0;
  const locs = [];
  while ((i = s.indexOf(name, i + 1)) >= 0 && n < 20) { locs.push(i); n++; }
  console.log('## ' + name + ' => ' + locs.join(','));
  if (ctx) {
    for (const loc of locs.slice(0, 4)) {
      console.log('--- @' + loc + ' ---');
      console.log(s.slice(Math.max(0, loc - ctx), loc + ctx));
    }
  }
}