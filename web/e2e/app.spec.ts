import { expect, test, type Page } from "@playwright/test";

const SETUP_TOKEN = process.env.AURA_SETUP_TOKEN || "e2e-setup-token";
const EMAIL = "owner@e2e.test";
const PASSWORD = "E2e-Passw0rd-long!";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(EMAIL);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: /^Autonomy \d/ })).toBeVisible();
}

test.describe.serial("AURA end to end", () => {
  test("first-time setup creates the owner and signs in", async ({ page }) => {
    await page.goto("/setup");
    await page.getByLabel("Setup token").fill(SETUP_TOKEN);
    await page.getByLabel("Organization name").fill("E2E Org");
    await page.getByLabel("Your name").fill("E2E Owner");
    await page.getByLabel("Email").fill(EMAIL);
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await page.getByLabel("Confirm password").fill(PASSWORD);
    await page.getByRole("button", { name: "Create owner account" }).click();
    await expect(page.getByText("E2E Org").first()).toBeVisible();
    await expect(page.getByRole("link", { name: /^Autonomy \d/ })).toBeVisible();
  });

  test("sign out and log in again", async ({ page }) => {
    await signIn(page);
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login/);
    await signIn(page);
  });

  test("wrong password is rejected", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(EMAIL);
    await page.getByLabel("Password").fill("not-the-password-123");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("alert")).toBeVisible();
  });

  test("create a product", async ({ page }) => {
    await signIn(page);
    await page.goto("/products");
    await page.getByLabel("Name", { exact: false }).first().fill("E2E Product");
    await page.getByRole("button", { name: /add/i }).last().click();
    await expect(page.getByText("E2E Product").first()).toBeVisible();
  });

  const pages = [
    "/",
    "/market",
    "/competitors",
    "/opportunities",
    "/strategy",
    "/growth",
    "/department",
    "/knowledge",
    "/approvals",
    "/content",
    "/settings/organization",
    "/settings/research",
  ];
  for (const path of pages) {
    test(`page ${path} renders without an error`, async ({ page }) => {
      await signIn(page);
      const res = await page.goto(path);
      expect(res?.status()).toBeLessThan(400);
      await expect(page.locator("h1").first()).toBeVisible();
      await expect(page.getByText(/Application error|Internal Server Error|This page couldn.t load/i)).toHaveCount(0);
    });
  }

  test("changing the autonomy level updates the header badge", async ({ page }) => {
    await signIn(page);
    await page.goto("/settings/organization");
    await page.getByRole("radio", { name: /^4\. / }).check();
    await page.getByRole("button", { name: "Save autonomy level" }).click();
    await expect(page.getByRole("link", { name: /^Autonomy 4/ })).toBeVisible();
  });

  test("emergency stop can be set and cleared", async ({ page }) => {
    await signIn(page);
    page.on("dialog", (d) => void d.accept());
    await page.goto("/");
    await page.getByRole("button", { name: "Emergency stop" }).click();
    await expect(page.getByText("Emergency stop is active.")).toBeVisible();
    await expect(page.getByText(/^EMERGENCY STOP:/)).toBeVisible();
    await page.getByLabel(/Type/).fill("RESUME");
    await page.getByRole("button", { name: "Clear emergency stop" }).click();
    await expect(page.getByText("Emergency stop is active.")).toHaveCount(0);
  });
});
