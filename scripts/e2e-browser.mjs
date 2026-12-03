/**
 * Browser-driven end-to-end check: real Plane session -> BFF -> harness -> UI.
 *
 * Usage: npm run e2e:browser
 * Env:   E2E_WEB_URL (default http://localhost:3000)
 *        E2E_PLANE_API (default http://localhost:8000)
 *        E2E_PLANE_EMAIL / E2E_PLANE_PASSWORD (required: a real Plane login)
 *
 * Every assertion prints PASS/FAIL; the process exits 1 when any assertion fails or the page
 * makes a 4xx/5xx call. This is the check that catches scope and identity regressions the
 * unit tests cannot see.
 */
import { chromium } from 'playwright';

const WEB = process.env.E2E_WEB_URL ?? 'http://localhost:3000';
const API = process.env.E2E_PLANE_API ?? 'http://localhost:8000';
const EMAIL = process.env.E2E_PLANE_EMAIL ?? '';
const PASSWORD = process.env.E2E_PLANE_PASSWORD ?? '';
let fails = 0;
const check = (ok, label, extra = '') => {
  if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? `  ${extra}` : ''}`);
};

if (!EMAIL || !PASSWORD) {
  console.error('{"status":"unverified","reason":"missing_credentials","detail":"set E2E_PLANE_EMAIL and E2E_PLANE_PASSWORD"}');
  process.exit(2);
}

const token = await fetch(`${API}/auth/get-csrf-token/`);
const csrf = ((token.headers.getSetCookie?.() ?? []).join(';').match(/csrftoken=([^;]+)/) ?? [])[1];
const login = await fetch(`${API}/auth/sign-in/`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-csrftoken': csrf, cookie: `csrftoken=${csrf}` },
  body: new URLSearchParams({ email: EMAIL, password: PASSWORD }),
  redirect: 'manual',
});
const session = ((login.headers.getSetCookie?.() ?? []).join(';').match(/session-id=([^;]+)/) ?? [])[1];
check(Boolean(session), 'Plane session', `status=${login.status}`);
if (!session) process.exit(1);

const headers = { cookie: `session-id=${session}`, origin: WEB, 'content-type': 'application/json', 'x-bff-session': '1' };
const sessionResponse = await fetch(`${WEB}/bff/session`, { method: 'POST', headers, body: '{}' });
const { token: bffToken, actor } = await sessionResponse.json();
const auth = { ...headers, authorization: `Bearer ${bffToken}` };
check(sessionResponse.status === 200 && Boolean(bffToken), 'BFF session', `tenant=${actor?.tenant}`);
check(actor?.canCreateProjects === true, 'actor may create projects');

const conversationResponse = await fetch(`${WEB}/bff/harness/v1/conversations`, {
  method: 'POST',
  headers: { ...auth, 'idempotency-key': `e2e-conv-${Date.now()}` },
  body: JSON.stringify({ title: `E2E ${new Date().toISOString().slice(11, 19)}` }),
});
const conversation = await conversationResponse.json();
check(conversationResponse.status === 201, 'create conversation', `id=${conversation.id}`);

const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
const sent = await fetch(`${WEB}/bff/harness/v1/conversations/${conversation.id}/messages`, {
  method: 'POST',
  headers: { ...auth, 'idempotency-key': `e2e-msg-${Date.now()}` },
  body: JSON.stringify({ text: `创建一个全新项目「E2E 检索基线 ${stamp}」，不复用任何现有项目，然后规划工作项`, client_message_id: `e2e-${Date.now()}` }),
});
check(sent.status === 202, 'send message', String(sent.status));

let decision = null;
for (let i = 0; i < 20; i++) {
  await new Promise((resolve) => setTimeout(resolve, 4000));
  const list = await (await fetch(`${WEB}/bff/harness/v1/conversations/${conversation.id}/decisions`, { headers: auth })).json();
  const item = list.items?.[0];
  if (item && item.status !== 'pending') { decision = item; break; }
}
check(Boolean(decision), 'superagent decision', decision ? `${decision.decision}/${decision.status}` : 'timeout');
check(decision?.decision === 'new_project', 'decision is new_project', String(decision?.decision));
const projectId = decision?.project_id;
check(Boolean(projectId), 'project id returned', String(projectId));

if (projectId) {
  const project = await fetch(`${WEB}/bff/harness/v1/projects/${encodeURIComponent(projectId)}`, { headers: auth });
  check(project.status === 200, 'GET project (plan card)', String(project.status));
  const summary = await fetch(`${WEB}/bff/harness/v1/projects/${encodeURIComponent(projectId)}/run-summary`, { headers: auth });
  check(summary.status === 200, 'GET run-summary', String(summary.status));
  const snapshot = await project.json().catch(() => null);
  const workitems = snapshot?.project?.data?.workitems ?? [];
  check(workitems.length > 0, 'plan has workitems', `count=${workitems.length}`);
  for (const item of workitems.slice(0, 3)) {
    const run = await fetch(`${WEB}/bff/harness/v1/projects/${encodeURIComponent(projectId)}/workitems/${encodeURIComponent(item.id)}/run`, { headers: auth });
    check(run.status === 200, `GET workitem run ${String(item.id).slice(0, 12)}`, String(run.status));
  }
}

let browser;
for (const channel of ['msedge', 'chrome', undefined]) {
  try { browser = await chromium.launch(channel ? { channel } : {}); break; } catch { /* try the next one */ }
}
const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
await context.addCookies([{ name: 'session-id', value: session, domain: new URL(WEB).hostname, path: '/' }]);
const page = await context.newPage();
const bad = [];
page.on('response', async (response) => {
  if (response.status() < 400) return;
  let body = '';
  try { body = (await response.text()).slice(0, 120); } catch { /* body already consumed */ }
  bad.push(`${response.status()} ${response.url().replace(WEB, '')} :: ${body}`);
});
await page.goto(`${WEB}/probe-lab/superagent/${conversation.id}/`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(8000);
const text = await page.locator('body').innerText();
check(!text.includes('未授权'), 'plan card has no auth error');
check(text.includes('当前计划') || text.includes('工作项'), 'plan card rendered');
check(bad.length === 0, 'no failed requests in the browser', bad.slice(0, 3).join(' | '));
await page.screenshot({ path: process.env.E2E_SCREENSHOT ?? 'data/e2e-browser.png', fullPage: false });
await browser.close();

console.log(`RESULT fails=${fails} conversation=${conversation.id} project=${projectId ?? 'none'}`);
if (fails > 0) {
  if (bad.length) console.log(bad.slice(0, 6).map((line) => `  ${line}`).join('\n'));
  process.exit(1);
}