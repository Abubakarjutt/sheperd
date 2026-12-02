// A Playwright spec: it must never run under the unit test runner.
import { expect, test } from "@playwright/test";

test("home page loads", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveTitle(/App/);
});
