#!/usr/bin/env node
/**
 * Which published mesh apps still run old shared code?
 *
 * Apps commit their built docs/, so a fix merged here reaches players only when
 * an app is rebuilt and pushed. An app's build writes docs/mesh-common.json
 * (see scaffold/template/scripts/build-pages.sh). This reads that file from each
 * live site and compares it with this checkout's origin/main.
 *
 *   node scripts/check-stale-consumers.mjs            every mesh-* repo
 *   node scripts/check-stale-consumers.mjs mesh-a b   only these (mesh- optional)
 *
 * Needs `gh` (to list repos) and an up-to-date origin/main here.
 * Exit 1 when an app is stale, 2 when a site could not be checked.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Paths that end up in an app's bundle. */
const SHIPPED = ["src", "package.json"];

/**
 * @param {string | null} stamp the `meshCommon` value the live site reports
 * @param {(rev: string) => number | null} changesSince commits touching shipped
 *   paths after `rev`, or null when `rev` is not a commit here
 */
export function classify(stamp, changesSince) {
  if (!stamp) return { state: "unstamped" };
  const dirty = stamp.endsWith("-dirty");
  const rev = dirty ? stamp.slice(0, -"-dirty".length) : stamp;
  const behind = /^[0-9a-f]{40}$/.test(rev) ? changesSince(rev) : null;
  if (behind === null) return { state: "unknown", rev };
  if (behind > 0) return { state: "stale", rev, behind };
  return dirty ? { state: "dirty", rev } : { state: "current", rev };
}

function changesSince(rev) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  try {
    const count = execFileSync(
      "git",
      ["-C", root, "rev-list", "--count", `${rev}..origin/main`, "--", ...SHIPPED],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    return Number(count.trim());
  } catch {
    return null;
  }
}

function listApps() {
  return execFileSync(
    "gh",
    ["repo", "list", "baditaflorin", "--limit", "1000", "--no-archived", "--json", "name", "--jq", ".[].name"],
    { encoding: "utf8" },
  )
    .split("\n")
    .filter((name) => name.startsWith("mesh-") && name !== "mesh-common");
}

async function liveStamp(app) {
  const site = `https://baditaflorin.github.io/${app}/`;
  const options = { signal: AbortSignal.timeout(15_000), cache: "no-store" };
  const response = await fetch(`${site}mesh-common.json`, options);
  if (response.ok) return { stamp: (await response.json()).meshCommon ?? null };
  if (response.status !== 404) throw new Error(`HTTP ${response.status}`);
  // No stamp: an app built before stamps, or a repo with no site at all.
  const index = await fetch(site, options);
  if (index.status === 404) return { noSite: true };
  return { stamp: null };
}

async function main(names) {
  const apps = names.length
    ? names.map((n) => (n.startsWith("mesh-") ? n : `mesh-${n}`))
    : listApps();
  const results = new Map();
  const queue = [...apps];
  const worker = async () => {
    for (let app = queue.shift(); app; app = queue.shift()) {
      try {
        const live = await liveStamp(app);
        results.set(app, live.noSite ? { state: "no-site" } : classify(live.stamp, changesSince));
      } catch (error) {
        results.set(app, { state: "unreachable", error: error.message });
      }
    }
  };
  await Promise.all(Array.from({ length: 12 }, worker));

  const counts = {};
  for (const app of [...results.keys()].sort()) {
    const result = results.get(app);
    counts[result.state] = (counts[result.state] ?? 0) + 1;
    if (result.state === "current" || result.state === "no-site") continue;
    const detail = result.behind
      ? ` ${result.rev.slice(0, 7)}, ${result.behind} shipped change(s) behind`
      : result.error
        ? ` ${result.error}`
        : "";
    // Unstamped apps are the long tail; name them only when asked for by name.
    if (result.state !== "unstamped" || names.length) console.log(`${result.state.padEnd(11)} ${app}${detail}`);
  }
  console.log(
    Object.entries(counts)
      .map(([state, n]) => `${state}: ${n}`)
      .join(", "),
  );
  return counts.stale ? 1 : counts.unreachable ? 2 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main(process.argv.slice(2));
}
