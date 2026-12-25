// A arms the round; when the panel turns green B is a little faster than A.
import { tryName, safeClick, clickByText, wait } from "./_helpers.mjs";

const green = (page) =>
  page.locator('.rx-playing[data-go="1"]').waitFor({ timeout: 8000 }).catch(() => {});

export default async function (a, b) {
  await tryName(a, "alice");
  await tryName(b, "bob");
  await wait(a, 1200);
  await clickByText(a, /arm round/i);
  await Promise.all([
    green(b).then(() => wait(b, 260)).then(() => safeClick(b, ".rx-panel")),
    green(a).then(() => wait(a, 420)).then(() => safeClick(a, ".rx-panel")),
  ]);
  await wait(a, 5000);
}
