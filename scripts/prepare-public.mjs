#!/usr/bin/env node
/**
 * 准备可对外公开的插件包（用户 2026-12-01 裁定：只发公开部分+插件本体，不发工作内容）。
 * 复制白名单文件到 _public/magpie-dumate-plus/，git init 干净单提交，跑 privacy-scan。
 * 内部工作产物（逆向笔记、抓包、验收报告、审查记录等 `_*` 目录与 docs 分析稿）一律不进公开包。
 * 用法: node scripts/prepare-public.mjs   （推送仍需用户当轮明确「发」+ 验收/审查通过）
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "_public", "magpie-dumate-plus");

const ROOT_FILES = [
  "index.mjs", "package.json", "registry-entry.json", "LICENSE", "NOTICE.md", "CHANGELOG.md",
  "README.md", "SECURITY.md", "CONTRIBUTING.md", "MAINTENANCE.md",
  "AGENTS.md", "HOOKS.md", "CHECKLIST.md", "ERROR-CODES.md", "GUIDE.md", "UPDATING.md",
  "MULTI-PROVIDER.md", "OFFICIAL-SOURCES.md", "RECYCLING.md", "SCORING.md", "README-TEMPLATE.md",
  ".gitignore",
];
const DIRS = ["src", "tests", "examples", ".github", "licenses"]; // 全量（.github 公开 CI；licenses 上游 MIT 全文）
const SCRIPTS = [
  "check.mjs", "check-ua.mjs", "check-error-codes.mjs", "check-docs.mjs", "check-maintenance.mjs",
  "check-actions.mjs", "check-magpie-stable.mjs", "privacy-scan.mjs", "app-icon.mjs",
  "contract-diff.mjs",
  "install-hooks.mjs", "publish-npm.mjs", "release.mjs", "create.mjs", "cli.mjs", "score.mjs",
  "probe-vision.mjs", "install-to-magpie.ps1", "prepare-public.mjs",
];
// vendor：只发官方原件 + 哈希清单，不发 derived 逆向副本
const VENDOR = ["device_info.node", "SHA256SUMS.txt", "banti/banti_500d9b9f70.js", "banti/banti_5509821d85.js"];

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const copy = (rel) => {
  const src = path.join(ROOT, rel);
  if (!fs.existsSync(src)) return;
  const dst = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
};
for (const f of ROOT_FILES) copy(f);
for (const d of DIRS) {
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = path.join(dir, e.name);
      if (e.isDirectory()) walk(rel); else copy(rel);
    }
  };
  walk(d);
}
for (const s of SCRIPTS) copy(path.join("scripts", s));
for (const v of VENDOR) copy(path.join("vendor", v));

// 干净 git 单提交（公开历史不含任何工作内容）
const git = (...a) => execFileSync("git", a, { cwd: OUT, stdio: "pipe" }).toString();
git("init", "-q");
git("add", "-A");
git("-c", "user.email=dev@local", "-c", "user.name=dev", "commit", "-qm", "magpie-dumate-plus: 百度搭子 DuMate 原生直通插件（公开包）");

// 脱敏门禁
const scan = execFileSync(process.execPath, [path.join(OUT, "scripts/privacy-scan.mjs")], { cwd: OUT }).toString();
console.log(scan.trim());
console.log("公开包:", OUT);
console.log("文件数:", git("ls-files").trim().split("\n").length);
console.log("注意: 推送需用户当轮明确「发」且验收/独立审查通过；本脚本只准备不推送。");