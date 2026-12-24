// 產生 assets/app.css：把網頁用到的 Tailwind 樣式先編譯好，瀏覽器不必再即時編譯。
// 平常不用手動執行：main 上的網頁有改動時，GitHub Actions 會自動重建。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import tailwind from 'tailwindcss';
import autoprefixer from 'autoprefixer';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sans = ['-apple-system', 'BlinkMacSystemFont', '"SF Pro Text"', '"PingFang TC"', '"Noto Sans TC"', '"Noto Sans CJK TC"', '"Microsoft JhengHei"', '"Segoe UI"', 'sans-serif'];
const config = {
  darkMode: 'class',
  content: [path.join(root, '*.html'), path.join(root, 'assets/*.js')],
  theme: { extend: {
    fontFamily: { sans, mono: sans },          // 數字改用等寬數字（tabular-nums），不用打字機字型
    colors: { brand: { 500: '#3b82f6', 600: '#2563eb' }, stockRed: '#ef4444', stockGreen: '#22c55e', limitUp: '#dc2626', limitDown: '#16a34a' },
    boxShadow: { xl: '0 1px 2px rgb(15 23 42 / .05), 0 8px 24px -12px rgb(15 23 42 / .18)' }
  } }
};

// 可讀性：最小字級 11px；淺色模式的淡灰字加深，對比足夠
const readable = { postcssPlugin: 'readable', OnceExit(css) {
  const size = { '8px': '11px', '9px': '11px', '10px': '11px', '11px': '12px' };
  css.walkDecls('font-size', d => { if (size[d.value]) d.value = size[d.value]; });
  css.walkRules('.text-slate-400', r => {
    const dark = r.clone({ selector: ':where(.dark) .text-slate-400' });
    r.walkDecls('color', d => { d.value = d.value.replace('148 163 184', '100 116 139'); });
    r.after(dark);
  });
} };

const src = path.join(root, 'tools/app.css'), out = path.join(root, 'assets/app.css');
const res = await postcss([tailwind(config), readable, autoprefixer({ overrideBrowserslist: ['iOS >= 13', 'last 3 versions'] })]).process(fs.readFileSync(src, 'utf8'), { from: src, to: out });
fs.writeFileSync(out, res.css);
console.log('assets/app.css', (res.css.length / 1024).toFixed(1) + ' KB');
