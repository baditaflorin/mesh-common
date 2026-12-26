// Opens published mesh apps the way people do and reports the ones that break.
// A green unit suite misses app-level loops and room mix-ups, so run this after
// publishing apps against a new mesh-common.
//
// usage: node scripts/probe-live.cjs [--jobs 4] [--out results.jsonl] <mesh-app>[:draw] ...
//   Needs @playwright/test with its Chromium, and network access to the live sites.
//   All apps:
//     gh repo list baditaflorin --limit 2000 --json name --jq '.[].name' \
//       | grep '^mesh-' | grep -vx mesh-common
//   ":draw" also requires three tabs to finish the same fair draw on their own.
//
// No tab of any app may render blank, raise a page error or hit an error
// boundary. In addition:
//   invite link  three tabs at #r=<room> all join that room
//   plain link   a new visitor never lands in the shared "default" room, a
//                second tab joins the first one, another browser does not
// Rooms are read from the BroadcastChannel names y-webrtc opens, so an app that
// joins only after a tap is noted as "no room joined", not reported as broken.
//
// Exits 1 when an app has a problem, after trying each such app a second time.

const fs = require("node:fs");
const { chromium } = require("@playwright/test");

// PROBE_SITE points the check at another host, such as a local copy of docs/.
const base = process.env.PROBE_SITE || "https://baditaflorin.github.io/";
const site = (app) => `${base}${app}/`;
const GENERATED_ROOM = /:[2-9a-z]{4}-[2-9a-z]{4}-[2-9a-z]{4}$/;
const SHARED_ROOM = /:default$/;
const INVITE_SETTLE_MS = 10_000;
const PLAIN_SETTLE_MS = 3_000;
const ROOM_WAIT_MS = 8_000;
const DRAW_WAIT_MS = 25_000;
const APP_LIMIT_MS = 120_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const argv = process.argv.slice(2);
function option(name, fallback) {
  const at = argv.indexOf(`--${name}`);
  return at < 0 ? fallback : argv.splice(at, 2)[1];
}
const jobs = Number(option("jobs", 4));
const out = option("out", "");

/** Runs in the page before the app's own scripts. */
function instrument() {
  // Tabs share localStorage: give each its own device id, or a roster counts
  // them as one person.
  const device = crypto.randomUUID();
  const get = Storage.prototype.getItem;
  Storage.prototype.getItem = function (key) {
    return String(key).endsWith(":deviceId:v1") ? device : get.call(this, key);
  };
  window.__rooms = [];
  window.BroadcastChannel = class extends BroadcastChannel {
    constructor(name) {
      super(name);
      window.__rooms.push(String(name));
    }
  };
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  window.__seeds = [];
  crypto.subtle.digest = (algorithm, data) => {
    const text = new TextDecoder().decode(data);
    if (text.startsWith('["mesh-fair-rng-seed"')) window.__seeds.push(text);
    return digest(algorithm, data);
  };
}

async function openTab(context, url, label, problems) {
  const page = await context.newPage();
  page.on("pageerror", (error) =>
    problems.add(`page error: ${String(error.message).slice(0, 160)}`),
  );
  page.on("console", (message) => {
    const text = message.text();
    if (
      /\[MeshErrorBoundary\]|WebrtcProvider failed|Maximum update depth|#185/.test(
        text,
      )
    )
      problems.add(`console: ${text.slice(0, 160)}`);
  });
  await page.goto(url, { waitUntil: "load", timeout: 30_000 });
  // Some apps only take part once the player has a name.
  const name = page.locator('input[placeholder*="name" i]:visible').first();
  await name
    .waitFor({ timeout: 1_500 })
    .then(() => name.fill(label))
    .then(() => name.blur())
    .catch(() => {});
  return page;
}

async function roomsOf(page) {
  await page
    .waitForFunction(
      () => window.__rooms.some((room) => room.includes(":")),
      null,
      {
        timeout: ROOM_WAIT_MS,
      },
    )
    .catch(() => {});
  const rooms = await page.evaluate(() =>
    window.__rooms.filter((room) => room.includes(":")),
  );
  return [...new Set(rooms)].sort();
}

async function checkRendered(pages, problems) {
  for (const page of pages) {
    const text = await page.evaluate(() => document.body.innerText.trim());
    if (!text) problems.add("a tab rendered blank");
    if (text.includes("Something broke inside this room"))
      problems.add("error boundary shown");
  }
}

async function checkInviteLink(browser, app, draw, result) {
  const context = await browser.newContext();
  try {
    await context.addInitScript(instrument);
    const room = `probe-${Math.random().toString(36).slice(2, 10)}`;
    const pages = [];
    for (let i = 1; i <= 3; i++)
      pages.push(
        await openTab(
          context,
          `${site(app)}#r=${room}`,
          `tab${i}`,
          result.problems,
        ),
      );
    await sleep(INVITE_SETTLE_MS);
    const rooms = await Promise.all(pages.map(roomsOf));
    const joined = rooms.filter((list) =>
      list.some((name) => name.endsWith(`:${room}`)),
    ).length;
    if (rooms.every((list) => list.length === 0))
      result.notes.push("invite: no room joined");
    else if (joined < pages.length)
      result.problems.add(`invite link not followed: ${JSON.stringify(rooms)}`);
    if (draw) {
      let seeds = [];
      let agreed = false;
      for (
        const end = Date.now() + DRAW_WAIT_MS;
        Date.now() < end && !agreed;
        await sleep(300)
      ) {
        seeds = await Promise.all(
          pages.map((p) => p.evaluate(() => window.__seeds.at(-1) || null)),
        );
        agreed =
          seeds.every(
            (seed) => seed && JSON.parse(seed)[5].length === pages.length,
          ) && new Set(seeds).size === 1;
      }
      if (!agreed) {
        const members = seeds.map((seed) =>
          seed ? JSON.parse(seed)[5].length : 0,
        );
        result.problems.add(
          `draw not finished: members per tab ${members.join("/")}`,
        );
      }
    }
    await checkRendered(pages, result.problems);
  } finally {
    await context.close();
  }
}

async function checkPlainLink(browser, app, result) {
  const here = await browser.newContext();
  const there = await browser.newContext();
  try {
    await here.addInitScript(instrument);
    await there.addInitScript(instrument);
    const first = await openTab(here, site(app), "tab1", result.problems);
    const firstRooms = await roomsOf(first);
    const second = await openTab(here, site(app), "tab2", result.problems);
    const other = await openTab(there, site(app), "other", result.problems);
    await sleep(PLAIN_SETTLE_MS);
    const [secondRooms, otherRooms] = await Promise.all(
      [second, other].map(roomsOf),
    );
    const all = [...firstRooms, ...secondRooms, ...otherRooms];
    const same = (a, b) => a.join() === b.join();
    if (all.length === 0) result.notes.push("plain: no room joined");
    else if (all.some((room) => SHARED_ROOM.test(room)))
      result.problems.add(
        `plain link joins the shared room: ${JSON.stringify(firstRooms)}`,
      );
    else if (!same(firstRooms, secondRooms))
      result.problems.add(
        `second tab is elsewhere: ${JSON.stringify(firstRooms)} and ${JSON.stringify(secondRooms)}`,
      );
    else if (same(firstRooms, otherRooms))
      result.problems.add(
        `two browsers share a room: ${JSON.stringify(firstRooms)}`,
      );
    else if (!firstRooms.some((room) => GENERATED_ROOM.test(room)))
      result.notes.push(`plain: own room naming ${JSON.stringify(firstRooms)}`);
    await checkRendered([first, second, other], result.problems);
  } finally {
    await here.close();
    await there.close();
  }
}

/** Is the site behind its repository, and which mesh-common was it built with? */
async function checkPublished(app, result) {
  const bundle = (html) => html.match(/assets\/index-[\w-]+\.js/)?.[0];
  const text = async (url) => {
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    return response.ok ? response.text() : "";
  };
  const [live, main, stamp] = await Promise.all([
    text(site(app)),
    text(
      `https://raw.githubusercontent.com/baditaflorin/${app}/HEAD/docs/index.html`,
    ),
    text(`${site(app)}mesh-common.json`),
  ]);
  if (!live) result.problems.add("site does not load");
  if (!main) result.notes.push("repository docs/index.html not read");
  else if (bundle(live) !== bundle(main))
    result.notes.push("live site differs from main");
  result.common = /"meshCommon":\s*"([0-9a-f]{7})/.exec(stamp)?.[1] ?? null;
}

async function probe(browser, spec) {
  const [app, mode] = spec.split(":");
  const result = { app, common: null, problems: new Set(), notes: [] };
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("check took too long")),
      APP_LIMIT_MS,
    );
  });
  try {
    await Promise.race([
      (async () => {
        await checkPublished(app, result);
        await checkInviteLink(browser, app, mode === "draw", result);
        await checkPlainLink(browser, app, result);
      })(),
      limit,
    ]);
  } catch (error) {
    result.problems.add(
      `check failed: ${String(error.message).split("\n")[0].slice(0, 160)}`,
    );
  } finally {
    clearTimeout(timer);
  }
  return { ...result, problems: [...result.problems] };
}

async function run(browser, specs, workers, report) {
  const queue = [...specs];
  const results = [];
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (let spec = queue.shift(); spec; spec = queue.shift()) {
        const result = await probe(browser, spec);
        results.push({ spec, ...result });
        report(result);
      }
    }),
  );
  return results;
}

(async () => {
  if (argv.length === 0) {
    console.error(
      "usage: node probe-live.cjs [--jobs 4] [--out file] <mesh-app>[:draw] ...",
    );
    process.exit(2);
  }
  const browser = await chromium.launch();
  const record = (entry) =>
    out && fs.appendFileSync(out, `${JSON.stringify(entry)}\n`);
  let done = 0;
  const first = await run(browser, argv, jobs, (result) => {
    record(result);
    const verdict = result.problems.length
      ? `PROBLEM ${result.problems.join("; ")}`
      : "ok";
    console.log(`${++done}/${argv.length} ${result.app} ${verdict}`);
  });
  const suspects = first
    .filter((result) => result.problems.length)
    .map((result) => result.spec);
  // A second try, one at a time, tells a lasting fault from a passing one. Both
  // are reported: a fault that passes alone can still be real under load.
  const second = await run(browser, suspects, 1, (result) => {
    record({ ...result, retry: true });
    const verdict = result.problems.length
      ? `STILL ${result.problems.join("; ")}`
      : "passed on retry";
    console.log(`retry ${result.app} ${verdict}`);
  });
  await browser.close();
  const lasting = second.filter((result) => result.problems.length).length;
  console.log(
    `SUMMARY checked=${first.length} problems=${suspects.length} lasting=${lasting}` +
      ` notes=${first.filter((result) => result.notes.length).length}`,
  );
  process.exit(suspects.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(2);
});
