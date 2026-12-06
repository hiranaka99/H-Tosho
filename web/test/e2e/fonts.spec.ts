import { expect, test } from "@playwright/test";
import { recommendationSet } from "./fixtures";

function firstFamily(fontFamily: string) {
  return fontFamily.split(",")[0].trim().replaceAll('"', "");
}

test("headings render in self-hosted Rubik and interface text in Figtree", async ({
  page,
}) => {
  const fontRequests: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (/\.woff2?$/.test(pathname)) fontRequests.push(pathname);
  });
  // Keep third-party catalog availability independent of the font check.
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({ json: recommendationSet() })
  );

  await page.goto("/");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const heading = page.getByRole("heading", { name: "Home", exact: true });
  await expect(heading).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  const loadedFamilies = await page.evaluate(() =>
    [...document.fonts]
      .filter((face) => face.status === "loaded")
      .map((face) => face.family.replaceAll('"', ""))
  );
  expect(loadedFamilies).toEqual(expect.arrayContaining(["Rubik", "Figtree"]));

  expect(
    firstFamily(await heading.evaluate((el) => getComputedStyle(el).fontFamily))
  ).toBe("Rubik");
  expect(
    firstFamily(
      await page.evaluate(() => getComputedStyle(document.body).fontFamily)
    )
  ).toBe("Figtree");

  expect(fontRequests.length).toBeGreaterThan(0);
  for (const request of fontRequests)
    expect(request).toMatch(
      /^\/fonts\/(figtree|rubik|jetbrainsmono)-[\w-]+\.woff2$/
    );
});
