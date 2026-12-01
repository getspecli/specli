// Records the promo video: node demo.mjs [out.mp4]
// Drives the built binary (../bin/specli) through the key features on a throw-away copy of ../examples
// (including the local examples/petstore, if present), records it with Playwright and encodes an
// H.264 mp4 that plays in every browser (yuv420p, faststart, no audio).
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { chromium } from '@playwright/test';

const here = import.meta.dirname;
const out = resolve(process.argv[2] ?? join(here, '..', 'docs', 'demo.mp4'));
const bin = resolve(here, '..', 'bin', 'specli');
const port = '4801';
const base = `http://127.0.0.1:${port}`;
const W = 1280;
const H = 720;

const work = mkdtempSync(join(tmpdir(), 'specli-demo-'));
const home = mkdtempSync(join(tmpdir(), 'specli-demo-home-'));
const raw = mkdtempSync(join(tmpdir(), 'specli-demo-video-'));
cpSync(resolve(here, '..', 'examples'), work, { recursive: true });
if (!existsSync(join(work, 'petstore', 'README.md'))) throw new Error('examples/petstore is missing');

// Demo content for the review features: agent context, a Kiro style feature spec and a split OpenAPI document.
const put = (rel, text) => {
  mkdirSync(dirname(join(work, rel)), { recursive: true });
  writeFileSync(join(work, rel), text);
};
put('AGENTS.md', '# Agents\n\nRun the tests before you commit. Keep specs short and testable.\n');
put('.kiro/steering/product.md', '# Product\n\nA shop for pets: browse, order, track.\n');
put('.kiro/steering/tech.md', '# Tech\n\nGo backend, REST with OpenAPI, PostgreSQL.\n');
put('.kiro/specs/login/requirements.md', `---
status: review
---
# Requirements: Login

## User stories

1. As a customer I can log in with my email and password.
2. After 5 failed attempts the account is locked for 15 minutes.
3. Sessions expire after 30 minutes of inactivity.

## Acceptance criteria

- A wrong password never reveals whether the email exists.
- A locked account shows the remaining time.
`);
put('.kiro/specs/login/tasks.md', `# Tasks

- [x] 1. User model and migration
- [ ] 2. Login endpoint
  - [ ] 2.1 Password hashing
  - [ ] 2.2 Rate limiting
- [ ] 3. Session expiry
- [ ] 4. Login form
- [ ] 5. Tests
`);
put('orders-api/openapi.yaml', `openapi: 3.0.3
info:
  title: Orders API
  version: 1.0.0
  description: Split into fragments with $ref, resolved in the browser.
paths:
  /orders:
    $ref: ./paths/orders.yaml
`);
put('orders-api/paths/orders.yaml', `get:
  summary: List orders
  tags: [orders]
  responses:
    '200':
      description: All orders of the customer
      content:
        application/json:
          schema:
            type: array
            items:
              $ref: ../schemas/order.yaml
post:
  summary: Place an order
  tags: [orders]
  requestBody:
    content:
      application/json:
        schema:
          $ref: ../schemas/order.yaml
  responses:
    '201':
      description: Created
`);
put('orders-api/schemas/order.yaml', `type: object
required: [petId, quantity]
properties:
  id: {type: integer, format: int64}
  petId: {type: integer, format: int64}
  quantity: {type: integer, minimum: 1}
  status:
    type: string
    enum: [placed, approved, delivered]
`);

const git = (...args) =>
  spawnSync('git', ['-C', work, '-c', 'user.name=Demo', '-c', 'user.email=demo@example.com', ...args], { stdio: 'ignore' });
git('init', '-q', '-b', 'main');
git('add', '-A');
git('commit', '-q', '-m', 'Baseline specs');

// What an agent changed since the last commit: a reworded requirement, ticked tasks, a new design.
put('.kiro/specs/login/requirements.md', `---
status: review
---
# Requirements: Login

## User stories

1. As a customer I can log in with my email and password.
2. After 3 failed attempts the account is locked for 30 minutes.
3. Sessions expire after 30 minutes of inactivity.
4. Passwords are hashed with argon2id.

## Acceptance criteria

- A wrong password never reveals whether the email exists.
- A locked account shows the remaining time.
`);
put('.kiro/specs/login/tasks.md', `# Tasks

- [x] 1. User model and migration
- [ ] 2. Login endpoint
  - [x] 2.1 Password hashing
  - [x] 2.2 Rate limiting
- [ ] 3. Session expiry
- [ ] 4. Login form
- [ ] 5. Tests
`);
put('.kiro/specs/login/design.md', '---\nstatus: draft\n---\n# Design: Login\n\nPOST /login checks the password with argon2id and creates a session.\n');

const server = spawn(bin, [work, '--no-open', '--port', port, '--no-update-check'], {
  stdio: 'ignore',
  env: { ...process.env, HOME: home, USERPROFILE: home },
});
const cleanup = () => {
  server.kill();
  for (const d of [work, home, raw]) rmSync(d, { recursive: true, force: true });
};
process.on('exit', cleanup);

for (let i = 0; i < 50; i++) {
  try {
    if ((await fetch(`${base}/api/info`)).ok) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 100));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: W, height: H },
  recordVideo: { dir: raw, size: { width: W, height: H } },
  colorScheme: 'light',
});
const page = await context.newPage();
page.on('dialog', (d) => d.accept()); // "unsaved changes" confirms must never block the recording
await page.goto(base);
await page.waitForSelector('#tree a.file', { state: 'attached' });

// ---- overlay: cursor, captions, title cards -------------------------------------------------
await page.evaluate(() => {
  const css = document.createElement('style');
  css.textContent = `
    #demo-cursor,#demo-ripple,#demo-cap{inset:auto;margin:0;border:0;overflow:visible;background:none}
    #demo-cursor{position:fixed;left:0;top:0;width:26px;height:26px;z-index:99999;pointer-events:none;
      transform:translate(-100px,-100px);transition:transform .02s linear;filter:drop-shadow(0 2px 3px rgba(0,0,0,.35))}
    #demo-ripple{position:fixed;z-index:99998;pointer-events:none;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;
      border:3px solid #8B5CF6;opacity:0;transform:scale(.3)}
    #demo-ripple.go{animation:demo-rip .5s ease-out}
    @keyframes demo-rip{0%{opacity:.9;transform:scale(.3)}100%{opacity:0;transform:scale(1.4)}}
    #demo-cap{position:fixed;left:50%;bottom:34px;transform:translate(-50%,12px);z-index:99990;max-width:980px;
      padding:14px 26px;border-radius:14px;background:rgba(15,15,26,.92);color:#fff;border:1px solid rgba(196,181,253,.35);
      font:600 24px/1.25 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;letter-spacing:-.01em;text-align:center;
      box-shadow:0 10px 40px rgba(0,0,0,.35);opacity:0;transition:opacity .35s,transform .35s;pointer-events:none}
    #demo-cap.on{opacity:1;transform:translate(-50%,0)}
    #demo-cap.top{bottom:auto;top:24px}
    #demo-cap b{color:#C4B5FD;font-weight:700}
    #demo-card{position:fixed;inset:0;z-index:99995;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:26px;
      color:#fff;text-align:center;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;
      background:linear-gradient(135deg,#8B5CF6 0%,#7C3AED 40%,#6D28D9 70%,#3B1A7A 100%);opacity:0;pointer-events:none;transition:opacity .6s}
    #demo-card.on{opacity:1}
    #demo-card::before{content:'';position:absolute;inset:0;
      background:radial-gradient(ellipse 80% 60% at 20% 50%,rgba(196,181,253,.3),transparent 70%),radial-gradient(ellipse 60% 80% at 80% 30%,rgba(76,29,149,.55),transparent 60%)}
    #demo-card>*{position:relative}
    #demo-card img{width:330px}
    #demo-card h2{margin:0;font-size:46px;font-weight:700;letter-spacing:-.03em}
    #demo-card p{margin:0;font-size:24px;opacity:.9}
    #demo-card .chip{font:500 26px ui-monospace,Menlo,Consolas,monospace;padding:14px 28px;border-radius:12px;
      background:rgba(15,15,26,.6);border:1px solid rgba(255,255,255,.18)}
    #demo-card .chip i{color:#C4B5FD;font-style:normal}
    #demo-card .caret{display:inline-block;width:12px;height:28px;background:#C4B5FD;vertical-align:-5px;margin-left:3px;animation:demo-blink 1s steps(1) infinite}
    @keyframes demo-blink{50%{opacity:0}}
    #demo-card .grid{display:flex;gap:12px;flex-wrap:wrap;justify-content:center;max-width:900px}
    #demo-card .grid span{padding:7px 16px;border-radius:999px;background:rgba(255,255,255,.14);border:1px solid rgba(255,255,255,.22);font-size:20px}`;
  document.head.appendChild(css);
  const cur = document.createElement('div');
  cur.id = 'demo-cursor';
  cur.innerHTML =
    '<svg viewBox="0 0 24 24" width="26" height="26"><path d="M4 2l15 9-6.5 1.6L9.5 19z" fill="#fff" stroke="#111" stroke-width="1.6" stroke-linejoin="round"/></svg>';
  const rip = document.createElement('div');
  rip.id = 'demo-ripple';
  const cap = document.createElement('div');
  cap.id = 'demo-cap';
  const card = document.createElement('div');
  card.id = 'demo-card';
  for (const el of [cur, rip, cap]) el.setAttribute('popover', 'manual');
  document.body.append(cur, rip, cap, card);
  for (const el of [cur, rip, cap]) el.showPopover();
  addEventListener('mousemove', (e) => (cur.style.transform = `translate(${e.clientX - 4}px,${e.clientY - 2}px)`), true);
  addEventListener(
    'mousedown',
    (e) => {
      rip.style.left = e.clientX + 'px';
      rip.style.top = e.clientY + 'px';
      rip.classList.remove('go');
      void rip.offsetWidth;
      rip.classList.add('go');
    },
    true,
  );
});

// Popovers live in the top layer; re-showing them puts them above any dialog opened since.
const raise = () =>
  page.evaluate(() => {
    for (const id of ['demo-ripple', 'demo-cap', 'demo-cursor']) {
      const el = document.getElementById(id);
      el.hidePopover();
      el.showPopover();
    }
  });
const caption = async (html, top = false) => {
  await raise();
  await page.evaluate(([h, t]) => {
    const c = document.getElementById('demo-cap');
    c.classList.toggle('top', t);
    if (!h) return c.classList.remove('on');
    c.innerHTML = h;
    c.classList.add('on');
  }, [html, top]);
};
const showCard = (html) =>
  page.evaluate((h) => {
    const c = document.getElementById('demo-card');
    c.innerHTML = h;
    c.classList.add('on');
  }, html);
const hideCard = () => page.evaluate(() => document.getElementById('demo-card').classList.remove('on'));

let mx = W / 2;
let my = H / 2;
const moveTo = async (loc, dx = 0, dy = 0) => {
  await loc.scrollIntoViewIfNeeded();
  const b = await loc.boundingBox();
  const x = b.x + Math.min(b.width / 2, 120) + dx;
  const y = b.y + b.height / 2 + dy;
  const dist = Math.hypot(x - mx, y - my);
  await page.mouse.move(x, y, { steps: Math.max(12, Math.round(dist / 18)) });
  mx = x;
  my = y;
};
const click = async (loc, opts = {}) => {
  await moveTo(loc);
  await sleep(220);
  await loc.click({ position: undefined, ...opts, force: true });
};
const scrollPreview = (to, sel = '#preview') =>
  page.locator(sel).evaluate((el, t) => el.scrollTo({ top: t, behavior: 'smooth' }), to);
const file = (p) => page.locator(`#tree a.file[data-path="${p}"]`);
const folder = (name) => page.locator('#tree details > summary', { hasText: name }).first();
const open = async (p) => {
  await click(file(p));
  await sleep(900);
};
const typeText = (text, delay = 55) => page.keyboard.type(text, { delay });
// Put the caret on the last line of the editor and prove it, so text never lands in the wrong place.
const caretToEnd = async () => {
  await click(page.locator('#editor .cm-line').last());
  await page.keyboard.press('Control+End');
  await sleep(300);
  const onLast = await page.evaluate(() => {
    const a = document.querySelector('#editor .cm-activeLine');
    const lines = document.querySelectorAll('#editor .cm-line');
    return !!a && a === lines[lines.length - 1];
  });
  if (!onLast) throw new Error('editor caret is not on the last line');
};

// ---- 1. intro -------------------------------------------------------------------------------
await showCard('');
await page.evaluate(() => document.getElementById('demo-card').classList.add('on'));
await page.evaluate(() => {
  document.getElementById('demo-card').style.transition = 'none';
});
await showCard(`
  <img src="/logo-white.svg" alt="specli" />
  <h2>Your specs, in the browser. From one command.</h2>
  <div class="chip"><i>$</i> <span id="demo-typed"></span><span class="caret"></span></div>`);
await sleep(700);
for (const ch of 'specli ./my-project') {
  await page.evaluate((c) => (document.getElementById('demo-typed').textContent += c), ch);
  await sleep(70);
}
await sleep(900);
await page.evaluate(() => {
  document.getElementById('demo-card').style.transition = 'opacity .6s';
});
await hideCard();
await sleep(900);

// ---- 2. context apart from specs, task progress --------------------------------------------
await caption('Agent context <b>pinned apart</b> from the specs');
await sleep(2200);
await click(folder('.kiro'));
await sleep(500);
await click(folder('specs'));
await sleep(500);
await click(folder('login'));
await caption('<b>Task progress</b> per file and per folder');
await sleep(2600);

// ---- 3. what changed -----------------------------------------------------------------------
await caption('See <b>exactly what changed</b> since the last commit');
await open('.kiro/specs/login/requirements.md');
await sleep(1000);
await click(page.locator('#diff'));
await sleep(4200);
await page.keyboard.press('Escape');
await sleep(600);
await open('.kiro/specs/login/tasks.md');
await sleep(1800);
await caption('Filter the unfinished work: <b>tasks:open</b>');
await page.locator('#filter').focus();
await typeText('tasks:open', 90);
await sleep(2400);
await page.locator('#filter').fill('');
await sleep(400);

// ---- 4. outline and folding ----------------------------------------------------------------
await caption('An <b>outline</b> with the length of every section, and <b>foldable</b> sections');
await click(folder('petstore'));
await sleep(500);
await open('petstore/README.md');
await click(page.locator('#modes button[data-mode="preview"]'));
await sleep(1200);
await click(page.locator('#outline'));
await sleep(2600);
const contents = page.locator('.md > h2', { hasText: 'Contents' });
await moveTo(contents);
await sleep(300);
await click(contents.locator('.fold-btn'));
await sleep(1500);
await click(page.locator('#outline-panel').getByRole('button', { name: 'Collapse all' }));
await sleep(1600);
await click(page.locator('#outline-panel').getByRole('button', { name: 'Expand all' }));
await sleep(900);
await click(page.locator('#outline'));
await click(page.locator('#modes button[data-mode="split"]'));
await sleep(500);

// ---- 5. live PlantUML ----------------------------------------------------------------------
await caption('Edit on the left, <b>see the diagram update</b> on the right');
await open('petstore/domain-model.puml');
await sleep(1500);
await caretToEnd();
await page.keyboard.press('ArrowUp');
await page.keyboard.press('Home');
await sleep(500);
await typeText('class Review\n');
await typeText('Review --> Pet : about\n');
await sleep(2200);
await page.keyboard.press('Control+s');
await sleep(1000);

// ---- 6. split OpenAPI ----------------------------------------------------------------------
await caption('OpenAPI split into files: <b>$ref</b> resolved in the browser');
await click(folder('orders-api'));
await sleep(500);
await click(folder('paths'));
await sleep(500);
await open('orders-api/openapi.yaml');
await click(page.locator('#modes button[data-mode="preview"]'));
await sleep(2800);
const op = page.locator('.swagger-ui .opblock-summary').first();
await click(op);
await sleep(3000);
await click(page.locator('#modes button[data-mode="split"]'));
await sleep(500);

// ---- 7. lint -------------------------------------------------------------------------------
await caption('Lint finds <b>TODOs, empty sections and broken links</b>');
await page.locator('#filter').focus();
await typeText('lint:', 120);
await sleep(1600);
await page.locator('#filter').fill('');
await open('petstore/decisions.md');
await sleep(600);
await click(page.locator('#lint'));
await sleep(2600);
await click(page.locator('#lint'));

// ---- 8. git --------------------------------------------------------------------------------
await caption('Review changes and <b>commit</b> from the browser');
await click(page.locator('.git-row'));
await sleep(900);
await raise();
await sleep(600);
await typeText('Login: stricter lockout, argon2id', 55);
await sleep(2000);
await page.locator('#git-close').click({ force: true }).catch(() => {});
await sleep(500);

// ---- 9. theme ------------------------------------------------------------------------------
await caption('Light, dark or auto. <b>Everything stays on your machine.</b>');
await open('petstore/README.md');
for (let i = 0; i < 3; i++) {
  const lum = await page.evaluate(() => {
    const m = getComputedStyle(document.body).backgroundColor.match(/\d+/g).map(Number);
    return (m[0] + m[1] + m[2]) / 3;
  });
  if (lum < 80) break;
  await click(page.locator('#theme'));
  await sleep(500);
}
await scrollPreview(400);
await sleep(2400);

// ---- 10. outro -----------------------------------------------------------------------------
await caption(null);
await showCard(`
  <img src="/logo-white.svg" alt="specli" />
  <h2>One binary. No cloud. Free and open source.</h2>
  <div class="grid"><span>Markdown</span><span>OpenAPI</span><span>AsyncAPI</span><span>PlantUML</span><span>Mermaid</span><span>CSV / TSV</span></div>
  <div class="chip"><i>$</i> brew install getspecli/tap/specli</div>
  <p>spec.li</p>`);
await sleep(4500);

const video = page.video();
await context.close();
await browser.close();
const webm = await video.path();
const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', webm]);
const dur = (parseFloat(String(probe.stdout)) - 0.6 - 0.9).toFixed(2); // drop the blank first frames and the black tail

mkdirSync(resolve(out, '..'), { recursive: true });
const enc = spawnSync(
  'ffmpeg',
  ['-y', '-ss', '0.6', '-t', String(dur), '-i', webm, '-vf', `scale=${W}:${H}:flags=lanczos,fps=30,format=yuv420p`, '-c:v', 'libx264', '-preset', 'veryslow', '-crf', '27', '-tune', 'stillimage', '-movflags', '+faststart', '-an', out],
  { stdio: 'inherit' },
);
if (enc.status !== 0) throw new Error('ffmpeg failed');
const poster = out.replace(/\.mp4$/, '-poster.jpg');
spawnSync('ffmpeg', ['-y', '-ss', '16', '-i', out, '-frames:v', '1', '-q:v', '3', poster], { stdio: 'ignore' });
console.log('wrote', out);
process.exit(0);
