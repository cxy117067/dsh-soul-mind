// 用无头 Edge + CDP 真实验证控制台各页签渲染、无 JS 报错
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const PORT = 9229
const dir = mkdtempSync(join(tmpdir(), 'soul-cdp-'))
const proc = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', '--user-data-dir=' + dir, '--remote-debugging-port=' + PORT, '--window-size=1440,1000', 'about:blank'], { stdio: 'ignore' })
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function getWs() { for (let i = 0; i < 40; i++) { try { const r = await fetch('http://127.0.0.1:' + PORT + '/json/list'); const j = await r.json(); const p = j.find(x => x.type === 'page'); if (p) return p.webSocketDebuggerUrl } catch {} await sleep(250) } throw new Error('no devtools') }
const ws = new WebSocket(await getWs())
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
let id = 0; const pending = new Map(); const errors = []
ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text); else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push('console.error: ' + m.params.args.map(a => a.value || a.description).join(' ')) }
const send = (method, params = {}) => new Promise(res => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })) })
const evalJs = async expr => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); return r.result?.result?.value }
await send('Runtime.enable'); await send('Page.enable')
await send('Page.navigate', { url: 'http://127.0.0.1:4318/' })
await sleep(2500)
const tabs = ['overview', 'kernel', 'traits', 'memory', 'episodes', 'search', 'mood', 'llm']
for (const k of tabs) {
  await evalJs("document.querySelector('nav button[data-k=\"" + k + "\"]').click()")
  await sleep(k === 'episodes' || k === 'memory' ? 900 : 500)
  const info = await evalJs("(() => { const t = document.querySelector('#tab-" + k + "'); const txt = t.innerText.replace(/\\s+/g,' ').trim(); return JSON.stringify({ on: t.classList.contains('on'), len: txt.length, head: txt.slice(0, 180) }) })()")
  console.log(k, info)
}
// 交互：在检索页真实点一次检索
await evalJs("document.querySelector('#sq').value='人格 记忆'; doSearch()"); await sleep(700)
console.log('search out:', (await evalJs("document.querySelector('#sout').innerText.slice(0,160).replace(/\\n/g,' | ')")))
await evalJs("document.querySelector('#ax').value='以后别叫我阿明，叫我主人。我特别喜欢猫，记住下周三要交周报，提醒我。'; doAnalyze('user')"); await sleep(600)
console.log('analyze out:', (await evalJs("document.querySelector('#aout').innerText.slice(0,260).replace(/\\n/g,' ')")))
// 截图各页
for (const k of ['overview', 'memory', 'mood']) {
  await evalJs("document.querySelector('nav button[data-k=\"" + k + "\"]').click()"); await sleep(800)
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  if (shot.result?.data) writeFileSync(join(process.env.SOUL_SHOT_DIR || '.', 'shot-' + k + '.png'), Buffer.from(shot.result.data, 'base64'))
}
console.log('JS errors:', errors.length ? errors.slice(0, 5).join(' || ') : 'none')
ws.close(); proc.kill(); await sleep(500); try { rmSync(dir, { recursive: true, force: true }) } catch {}
process.exit(0)
