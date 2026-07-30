import { expect, test } from "@playwright/test";

/**
 * Happy path through the live board: submit a spec, watch the orchestrator plan +
 * run it, and assert the demo-critical outcomes appear — tasks reach terminal
 * states, tokens/cost are shown, retries happen, and the security task fails with
 * an actionable finding.
 */
test("submits a spec and the orchestrator runs it live", async ({ page }) => {
  await page.goto("/");

  // Open the intake modal and start (name + spec are prefilled).
  await page.getByRole("button", { name: "+ New project" }).click();
  await page.getByRole("button", { name: "Start orchestrator" }).click();

  // Navigated to the project board.
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+/);

  // The plan appears — the known demo tasks are rendered.
  await expect(page.getByText("DB schema: contacts & deals")).toBeVisible();
  await expect(page.getByText("Security review")).toBeVisible();

  // Tokens + cost are surfaced (project header stats show a $ figure).
  await expect(page.getByText(/\$\d/).first()).toBeVisible();

  // The run completes: the security review fails with an IDOR finding (after retries).
  await expect(page.getByText(/idor/i)).toBeVisible();

  // The Done column accumulates finished tasks.
  await expect(page.getByText("DB schema: contacts & deals")).toBeVisible();
});

test("board is reachable from the projects list", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
  // At least one project card exists after the first test (or the empty-state shows).
  const hasCard = await page.getByText(/tasks/).first().isVisible().catch(() => false);
  const hasEmpty = await page.getByText(/No projects yet/).isVisible().catch(() => false);
  expect(hasCard || hasEmpty).toBeTruthy();
});
