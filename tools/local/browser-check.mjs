#!/usr/bin/env node
/**
 * End-to-end browser check of both web apps against the running local stack (tools/local), driven
 * through the Chrome DevTools Protocol in a headless Chromium-family browser. No dependencies.
 *
 *   node tools/local/browser-check.mjs
 *
 * Browser: $HOS_BROWSER, else the first found of Chrome, Chromium or Edge in their standard
 * locations (Windows, Linux, macOS). Prerequisites: the stack is running (start-all.ps1) and the
 * Control Plane operator `leptron.admin` has a grant (tools/local/README.md). The script provisions
 * its own organization through tools/local/demo-workflow.mjs. Screenshots of failures are written
 * to .local/browser-check/. Exit code 0 only if every check passes.
 *
 * Checks: PKCE sign-in to the Control Plane; no token in browser storage; reload forgets the token;
 * operators are re-prompted; sign-in without MFA is refused; sign-out ends the provider session;
 * hotel administrator sign-in shows cell data; provider session reused without a prompt.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CP = process.env.HOS_CP_WEB ?? 'http://127.0.0.1:5174';
const WEB = process.env.HOS_WEB ?? 'http://127.0.0.1:5173';
const IDP = process.env.HOS_IDP ?? 'http://127.0.0.1:4100';
const OPERATOR = process.env.HOS_OPERATOR ?? 'leptron.admin';
const HOTEL_ADMIN = `browser.check.${Date.now().toString(36)}`;
const out = join(root, '.local', 'browser-check');
mkdirSync(out, { recursive: true });

function findBrowser() {
  if (process.env.HOS_BROWSER) return process.env.HOS_BROWSER;
  const candidates = {
    win32: [
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    ],
    darwin: [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ],
  }[process.platform];
  for (const path of candidates ?? []) if (existsSync(path)) return path;
  for (const name of [
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
    'microsoft-edge',
  ]) {
    const found = spawnSync('which', [name], { encoding: 'utf8' });
    if (found.status === 0 && found.stdout.trim()) return found.stdout.trim();
  }
  throw new Error('No Chromium-family browser found; set HOS_BROWSER to its executable.');
}

// 1. Data: an organization whose first administrator is this run's hotel admin.
const demo = spawnSync(
  process.execPath,
  [join(root, 'tools/local/demo-workflow.mjs'), OPERATOR, HOTEL_ADMIN],
  {
    encoding: 'utf8',
  },
);
if (demo.status !== 0) {
  console.error(demo.stdout, demo.stderr);
  throw new Error('demo-workflow failed: is the stack running?');
}
const propertyName = /properties: (.+?) \(/.exec(demo.stdout)?.[1];
if (!propertyName) throw new Error('could not read the provisioned property name');

// Seeded hotel data for the reservation journey (room types, rates, guests, reservations).
const seed = spawnSync(process.execPath, [join(root, 'tools/local/seed-hotel.mjs'), HOTEL_ADMIN], {
  encoding: 'utf8',
});
if (seed.status !== 0) {
  console.error(seed.stdout, seed.stderr);
  throw new Error('seed-hotel failed');
}

// 2. Browser.
const profile = mkdtempSync(join(tmpdir(), 'hos-browser-check-'));
const PORT = 9300 + Math.floor(Math.random() * 500);
const browser = spawn(
  findBrowser(),
  [
    '--headless=new',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--window-size=1280,1400',
    '--no-first-run',
    '--no-default-browser-check',
    // Containers often run as root, where Chromium refuses its sandbox; CI runners are not root.
    ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
    'about:blank',
  ],
  { stdio: 'ignore' },
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let page;
for (let i = 0; i < 100 && page === undefined; i += 1) {
  try {
    page = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find(
      (t) => t.type === 'page',
    );
  } catch {
    /* browser still starting */
  }
  if (page === undefined) await sleep(150);
}
if (page === undefined) throw new Error('browser did not start');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 0;
const pending = new Map();
ws.addEventListener('message', (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id !== undefined && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
});
const send = (method, params = {}) =>
  new Promise((r) => {
    id += 1;
    pending.set(id, r);
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails)
    throw new Error(r.result.exceptionDetails.exception?.description ?? 'evaluation failed');
  return r.result?.result?.value;
};
const shot = async (name) => {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  if (r.result?.data) writeFileSync(join(out, `${name}.png`), Buffer.from(r.result.data, 'base64'));
};
const waitFor = async (expression, what, timeout = 15_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await evaluate(expression).catch(() => false)) return;
    await sleep(150);
  }
  await shot(`FAILED-${what.replace(/\W+/g, '_')}`);
  throw new Error(`timed out waiting for: ${what}`);
};
const hasText = (t) => `document.body.innerText.includes(${JSON.stringify(t)})`;
const setField = (label, value) =>
  evaluate(`(() => {
    const l = [...document.querySelectorAll('label')].find((x) => x.textContent.trim().startsWith(${JSON.stringify(label)}));
    if (!l) throw new Error('no field ' + ${JSON.stringify(label)});
    const el = l.querySelector('input, select');
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    return true;
  })()`);
const selectByText = (label, optionPrefix) =>
  evaluate(`(() => {
    const l = [...document.querySelectorAll('label')].find((x) => x.textContent.trim().startsWith(${JSON.stringify(label)}));
    if (!l) throw new Error('no field ' + ${JSON.stringify(label)});
    const el = l.querySelector('select');
    const o = [...el.options].find((x) => x.textContent.trim().startsWith(${JSON.stringify(optionPrefix)}));
    if (!o) throw new Error('no option ' + ${JSON.stringify(optionPrefix)});
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, o.value);
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
const clickButtonStarting = (prefix) =>
  evaluate(
    `(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim().startsWith(${JSON.stringify(prefix)})); if (!b) throw new Error('no button ' + ${JSON.stringify(prefix)}); b.click(); return true; })()`,
  );
const firstRoomOption = () =>
  evaluate(
    `(() => { const l = [...document.querySelectorAll('label')].find((x) => x.textContent.trim().startsWith('Assign room')); const o = l && [...l.querySelectorAll('option')].find((x) => x.value !== ''); return o ? o.value : ''; })()`,
  );
const clickButton = (label) =>
  evaluate(
    `(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); if (!b) throw new Error('no button ${label}'); b.click(); return true; })()`,
  );
const go = async (url) => {
  await send('Page.navigate', { url });
  await waitFor(
    `document.readyState === 'complete' && !!document.querySelector('#root > *')`,
    `load ${url}`,
  );
};
const providerSignIn = async (subject, mfa) => {
  await waitFor(
    `location.href.startsWith(${JSON.stringify(`${IDP}/`)}) && !!document.querySelector('input[name=subject]')`,
    'provider sign-in page',
  );
  await evaluate(
    `(() => { document.querySelector('input[name=subject]').value = ${JSON.stringify(subject)}; document.querySelector('input[name=mfa]').checked = ${mfa}; document.querySelector('form').submit(); return true; })()`,
  );
};

let failures = 0;
const check = async (name, fn) => {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}: ${error.message}`);
    throw error;
  }
};

try {
  await go(`${CP}/`);
  await check('Control Plane shows the sign-in page', () =>
    waitFor(hasText('Operator sign-in'), 'operator sign-in'),
  );
  await clickButton('Sign in');
  await providerSignIn(OPERATOR, true);
  await check(
    'operator signs in through the provider (PKCE); no code left in the address bar',
    async () => {
      await waitFor(
        `!location.search.includes('code=') && !!document.querySelector('nav')`,
        'signed-in console',
      );
      if ((await evaluate('location.href')).includes('state='))
        throw new Error('state left in URL');
    },
  );
  await check('no token in sessionStorage or localStorage', async () => {
    const keys = JSON.parse(
      await evaluate(
        'JSON.stringify([...Object.keys(sessionStorage), ...Object.keys(localStorage)])',
      ),
    );
    if (keys.length) throw new Error(`storage keys: ${keys.join(', ')}`);
  });
  await go(`${CP}/`);
  await check('a reload forgets the in-memory token', () =>
    waitFor(hasText('Operator sign-in'), 'sign-in after reload'),
  );
  await clickButton('Sign in');
  await check('operators are prompted again (prompt=login)', () => providerSignIn(OPERATOR, false));
  await check('without MFA the Control Plane refuses (mfa_required)', () =>
    waitFor(hasText('mfa_required'), 'mfa_required'),
  );
  await check('sign-out ends the provider session and returns to the console', async () => {
    await clickButton('Sign in as someone else');
    await waitFor(
      `location.href.startsWith(${JSON.stringify(CP)}) && ${hasText('Operator sign-in')}`,
      'back after sign-out',
    );
  });
  await go(`${WEB}/`);
  await waitFor(hasText('Sign in'), 'hotel sign-in');
  await clickButton('Sign in');
  await providerSignIn(HOTEL_ADMIN, true);
  await check('hotel administrator signs in and sees the organization from the cell API', () =>
    waitFor(hasText(propertyName), 'property listed'),
  );
  await go(`${WEB}/`);
  await waitFor(hasText('Sign in'), 'hotel sign-in after reload');
  await clickButton('Sign in');
  await check('while the provider session lasts, sign-in completes without a prompt', () =>
    waitFor(hasText(propertyName), 'silent sign-in'),
  );

  // The reservation journey through the hotel workspace (seeded data; every value from the API).
  await check('front desk lists the seeded arrival and in-house guest', async () => {
    await clickButton('Front desk'); // the workspace opens on the dashboard
    await waitFor(hasText('Arrivals (1)'), 'arrivals list');
    await waitFor(hasText('In house (1)'), 'in-house list');
  });
  await clickButton('New reservation');
  await waitFor(
    `!!document.querySelector('form[aria-label="Availability search"]')`,
    'availability form',
  );
  // Arrival and departure default to the property's business date and the next day.
  await setField('Adults', '2');
  await clickButton('Search availability');
  await check('availability search shows bookable room types with prices', () =>
    waitFor(hasText('Select Harbour Suite'), 'suite bookable'),
  );
  await clickButton('Select Harbour Suite');
  await setField('Find a guest (name)', 'Tanaka');
  await clickButton('Find');
  await waitFor(
    `[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Mei Tanaka')`,
    'guest found',
  );
  await clickButton('Mei Tanaka');
  await clickButtonStarting('Book Harbour Suite');
  await check('booking confirms the reservation (hold committed, then confirmed)', () =>
    waitFor(
      `/Reservation [A-HJ-NP-Z2-9]{8}/.test(document.body.innerText) && ${hasText('confirmed')}`,
      'confirmed reservation',
    ),
  );
  const room = await firstRoomOption();
  if (!room) throw new Error('no free suite to assign');
  await setField('Assign room', room);
  await clickButton('Assign');
  await check('a room is assigned', () => waitFor(`!${hasText('not assigned')}`, 'room assigned'));
  await clickButton('Check in');
  await check('check-in moves the reservation in house', () =>
    waitFor(hasText('in house'), 'in house'),
  );
  await check('the folio opens at check-in with the room charge', () =>
    waitFor(
      `!!document.querySelector('table[aria-label="Folio postings"]') && ${hasText('Room charge')}`,
      'folio',
    ),
  );
  await setField('Payment amount', '12000');
  await setField('Reference', 'CASH-1');
  await clickButton('Record payment');
  await check('a cash payment settles the folio (posted from the payment event)', () =>
    waitFor(
      `[...document.querySelectorAll('dl.kv dd strong')].some((e) => e.textContent.trim().endsWith(' 0.00'))`,
      'zero balance',
      20_000,
    ),
  );
  await clickButton('Check out');
  await check('check-out completes the stay', () => waitFor(hasText('checked out'), 'checked out'));
  // Stay history is a read copy built from reservation events by the worker (eventually consistent):
  // reopen the guest until the copy reflects the check-out.
  await check(
    'the guest profile shows the checked-out stay (built from reservation events)',
    async () => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await clickButton('Guests');
        await waitFor(
          `!!document.querySelector('form[aria-label="Guest search"]')`,
          'guest search',
        );
        await setField('Name', 'Tanaka');
        await clickButton('Search guests');
        await waitFor(
          `[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Mei Tanaka')`,
          'guest listed',
        );
        await clickButton('Mei Tanaka');
        // The history is a read copy filled by an event consumer: until it has run, the profile says
        // "No stays recorded yet" and has no table, so look again instead of waiting on this page.
        await waitFor(
          `!!document.querySelector('table[aria-label="Stay history"]') || document.body.innerText.includes('No stays recorded yet')`,
          'stay history section',
        );
        if (
          await evaluate(
            `[...document.querySelectorAll('table[aria-label="Stay history"] td')].some((td) => td.textContent.includes('checked out'))`,
          )
        )
          return;
        await sleep(1000);
      }
      await shot('FAILED-stay_history');
      throw new Error('stay history never showed the check-out');
    },
  );

  await check(
    'housekeeping: the checked-out room has a checkout task (from the event)',
    async () => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await clickButton('Front desk');
        await clickButton('Housekeeping');
        await waitFor(
          `!!document.querySelector('table[aria-label="Room status"]')`,
          'housekeeping board',
        );
        const shown = `[...document.querySelectorAll('table[aria-label="Housekeeping tasks"] td')].some((td) => td.textContent.startsWith('checkout'))`;
        for (let wait = 0; wait < 20; wait += 1) {
          if (await evaluate(shown)) return;
          await sleep(150);
        }
      }
      throw new Error('checkout task never appeared');
    },
  );
  await clickButton('Complete');
  await waitFor(
    `[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Approve')`,
    'approve button',
  );
  await clickButton('Approve');
  await check('cleaning and inspection make the room inspected', () =>
    waitFor(
      `[...document.querySelectorAll('table[aria-label="Housekeeping tasks"] td')].some((td) => td.textContent.trim() === 'inspected')`,
      'inspected task',
    ),
  );
  // Property setup through the screen (B1): a new room type, rooms, a rate plan and a rate, then a
  // booking against them. Every step is a real, permission-checked request; the booking screen reads
  // the new configuration back from the API.
  await check(
    'setup: add a room type, rooms, a rate plan and a rate through the Setup screen',
    async () => {
      await clickButton('Setup');
      await waitFor(
        `!!document.querySelector('table[aria-label="Room types"]')`,
        'room types table',
      );
      await setField('Code', 'SUP');
      await setField('Name', 'Superior Garden');
      await setField('Sleeps (maximum guests)', '2');
      await clickButton('Add room type');
      await waitFor(hasText('Room type SUP added'), 'room type added');
      await clickButton('Rooms');
      await waitFor(`!!document.querySelector('form[aria-label="Add rooms"]')`, 'add rooms form');
      await waitFor(
        `[...document.querySelectorAll('label')].some((l) => l.textContent.trim().startsWith('Room type') && [...(l.querySelector('select')?.options ?? [])].some((o) => o.textContent.trim().startsWith('SUP')))`,
        'new room type offered when adding rooms',
      );
      await selectByText('Room type', 'SUP');
      await setField('Room numbers', '501-503');
      await clickButton('Add rooms');
      await waitFor(hasText('3 rooms added'), 'rooms added');
      await clickButton('Rate plans');
      await waitFor(
        `!!document.querySelector('form[aria-label="Add rate plan"]')`,
        'add plan form',
      );
      await setField('Plan code', 'WEB');
      await setField('Plan name', 'Web rate');
      await waitFor(
        `[...document.querySelectorAll('label')].some((l) => l.textContent.trim().startsWith('Currency') && l.querySelector('input').value === 'INR')`,
        'currency defaults from the property configuration',
      );
      await clickButton('Add rate plan');
      await waitFor(hasText('Rate plan WEB added'), 'plan added');
      await clickButton('Rates and restrictions');
      await waitFor(`!!document.querySelector('form[aria-label="Set rate"]')`, 'rate form');
      await selectByText('Rate plan', 'WEB');
      await selectByText('Room type', 'SUP');
      await setField('Rate per night', '7000');
      await clickButton('Apply rate');
      await waitFor(hasText('Rate INR 7000 set for SUP on WEB'), 'rate set');
      await waitFor(
        `!!document.querySelector('table[aria-label="Rate calendar"]') && ${hasText('INR 7,000.00')}`,
        'calendar shows the new rate',
      );
    },
  );
  await check(
    'setup: the new room type is bookable at the new rate on the booking screen',
    async () => {
      await clickButton('New reservation');
      await waitFor(
        `!!document.querySelector('form[aria-label="Availability search"]')`,
        'availability form',
      );
      await selectByText('Rate plan', 'Web rate');
      await clickButton('Search availability');
      await waitFor(hasText('Select Superior Garden'), 'new type offered');
      await waitFor(hasText('INR 7,000.00'), 'priced at the new rate');
    },
  );
  // Night audit (O1, TQ-04): the screen shows the business date, the property time zone, the audit status
  // and the checklist from the API; closing the day is a real, MFA-protected request that advances the
  // date, writes a snapshot that can be verified, and records the run.
  const tickIfPresent = (prefix) =>
    evaluate(
      `(() => { const l = [...document.querySelectorAll('label')].find((x) => x.textContent.trim().startsWith(${JSON.stringify(prefix)})); if (!l) return false; const i = l.querySelector('input'); if (!i.checked) i.click(); return true; })()`,
    );
  let auditDate = '';
  await check(
    'night audit: the screen shows the business date, time zone, status and checklist',
    async () => {
      await clickButton('Night audit');
      await waitFor(hasText('Trading on (business date)'), 'business date metric');
      await waitFor(hasText('Property time zone:'), 'property time zone');
      await waitFor(hasText('Audit status'), 'audit status');
      await waitFor(
        `!!document.querySelector('table[aria-label="Reconciliation"]') || ${hasText('has been posted to')}`,
        'reconciliation',
      );
      auditDate = await evaluate(
        `(() => { const dt = [...document.querySelectorAll('dt')].find((x) => x.textContent.includes('Trading on')); return dt.parentElement.querySelector('dd').textContent.trim().slice(0, 10); })()`,
      );
      if (!/^\d{4}-\d{2}-\d{2}$/.test(auditDate)) throw new Error(`bad business date ${auditDate}`);
    },
  );
  await check(
    'night audit: closing the day advances the business date and records the run',
    async () => {
      await tickIfPresent('Mark these');
      await tickIfPresent('I have reviewed the checklist');
      await waitFor(
        `[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === ${JSON.stringify(`Close business day ${auditDate}`)} && !b.disabled)`,
        'close button enabled',
      );
      await clickButton(`Close business day ${auditDate}`);
      await waitFor(hasText(`Business day ${auditDate} closed`), 'closed message');
      await waitFor(hasText('Daily snapshot recorded'), 'snapshot recorded');
      await waitFor(
        `!!document.querySelector('table[aria-label="Closed days"]') && !!document.querySelector('table[aria-label="Audit runs"]')`,
        'closed days and runs tables',
      );
      await waitFor(
        `(() => { const dt = [...document.querySelectorAll('dt')].find((x) => x.textContent.includes('Trading on')); return dt && dt.parentElement.querySelector('dd').textContent.trim().slice(0, 10) !== ${JSON.stringify(auditDate)}; })()`,
        'the business date advanced',
      );
    },
  );
  await check('night audit: the closed day snapshot verifies through the API', async () => {
    await clickButton(`Verify ${auditDate}`);
    await waitFor(hasText('the stored figures match their checksum'), 'snapshot verified');
  });
} catch {
  /* reported above */
} finally {
  ws.close();
  browser.kill();
  await sleep(300);
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* the browser may still hold files on Windows; the folder is in the temp directory */
  }
}
console.log(
  failures === 0
    ? 'All browser checks passed.'
    : `${failures} browser check(s) failed; screenshots in ${out}`,
);
process.exitCode = failures === 0 ? 0 : 1;
