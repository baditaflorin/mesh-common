// A gives the clues for red, B guesses: A deals, and B taps three words.
import { tryName, safeClick, clickByText, wait } from "./_helpers.mjs";

export default async function (a, b) {
  await tryName(a, "alice");
  await tryName(b, "bob");
  await wait(a, 700);
  await safeClick(a, (p) =>
    p.locator(".cn-red").getByRole("button", { name: /spymaster/i }),
  );
  await wait(a, 700);
  await safeClick(b, (p) =>
    p.locator(".cn-red").getByRole("button", { name: /operative/i }),
  );
  await wait(a, 1500);
  await clickByText(a, /deal a board/i);
  await wait(a, 2500);
  // Blue may start: B then has no turn, so A's key is what the picture shows.
  for (let i = 0; i < 3; i++) {
    const keyed = await a.locator(".cn-tile.cn-c-red.is-keyed").first();
    const word = (await keyed.count()) ? await keyed.innerText() : "";
    if (word)
      await safeClick(b, (p) => p.getByRole("button", { name: word, exact: true }));
    await wait(a, 2000);
  }
}
