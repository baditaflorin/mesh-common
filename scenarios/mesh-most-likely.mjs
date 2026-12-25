// A opens a deck, both vote on the card, and the votes open for everybody.
import { tryName, safeClick, clickByText, wait } from "./_helpers.mjs";

export default async function (a, b) {
  await tryName(a, "alice");
  await tryName(b, "bob");
  await wait(a, 1500);
  await safeClick(a, ".ml-deck-card");
  await wait(a, 2500);
  await safeClick(b, (p) => p.locator(".ml-vote").first());
  await wait(a, 1500);
  await safeClick(a, (p) => p.locator(".ml-vote").first());
  await wait(a, 2000);
  await clickByText(a, /^reveal$/i);
  await wait(a, 5000);
}
