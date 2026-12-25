// Both phones give their part of the seed; A draws an order, then draws again.
import { tryName, safeClick, wait } from "./_helpers.mjs";

export default async function (a, b) {
  await tryName(a, "alice");
  await tryName(b, "bob");
  await wait(a, 1500);
  await safeClick(a, (p) => p.locator(".pk-mode").nth(1));
  await wait(a, 2000);
  await safeClick(a, ".pk-primary");
  await wait(a, 4000);
  await safeClick(b, ".pk-reroll");
  await wait(a, 5000);
}
