// E2E 测试脚本：扮演"手机端"，轮询桥的待处理条目并自动用第一个选项应答。
// 用法：先启动 bridge.mjs，再运行 node e2e-test.mjs（配合任意一条真实提问/审批使用）。
// 密钥从 config.json 读取，不硬编码。
import { readFileSync } from 'node:fs';

const cfg = JSON.parse(readFileSync(new URL('./config.json', import.meta.url), 'utf8'));
const KEY = cfg.web.accessKey;
const BASE = `http://127.0.0.1:${cfg.web.port}`;

async function main() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(BASE + '/api/items?k=' + KEY);
      const j = await r.json();
      const p = (j.pending || [])[0];
      if (p) {
        const page = await fetch(BASE + '/a/' + p.token + '?k=' + KEY);
        const html = await page.text();
        const m = html.match(/data-qid="([^"]+)"/);
        const id = m ? m[1] : '(unknown)';
        const rr = await fetch(BASE + '/a/' + p.token + '?k=' + KEY, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ k: KEY, answers: [{ id, selected: ['确认'] }] }),
        });
        console.log('E2E answered token=' + p.token + ' qid=' + id + ' -> ' + await rr.text());
        return;
      }
    } catch (e) { console.log('poll error: ' + e.message); }
    await new Promise((r2) => setTimeout(r2, 500));
  }
  console.log('E2E timeout: no pending item within 30s');
}
main();
