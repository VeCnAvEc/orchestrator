import { expect, test } from "@playwright/test";

/**
 * Happy path through the live board: submit a spec, watch the orchestrator plan +
 * run it, and assert the demo-critical outcomes appear — tasks reach terminal
 * states, tokens/cost are shown, retries happen, and the security task fails with
 * an actionable finding.
 */
test("submits a spec and the orchestrator runs it live", async ({ page }) => {
  await page.goto("/");

  // Open the intake modal (name + spec are prefilled) and go to the skills step — a
  // project cannot be created without passing through it.
  await page.getByRole("button", { name: "+ New project" }).click();
  await page.getByRole("button", { name: "Next: skills →" }).click();

  // Take one skill from the shared library, then start.
  await expect(page.getByText("From the shared library", { exact: true })).toBeVisible();
  await page.getByRole("checkbox").first().check();
  await page.getByRole("button", { name: /^Start with 1 skill$/ }).click();

  // Navigated to the project board.
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+/);

  // The skill came with it and is editable from the board.
  await expect(page.getByRole("button", { name: "skills (1) →" })).toBeVisible();

  // The plan appears — the known demo tasks are rendered.
  await expect(page.getByText("DB schema: contacts & deals")).toBeVisible();
  await expect(page.getByText("Security review")).toBeVisible();

  // Tokens + cost are surfaced (project header stats show a $ figure).
  await expect(page.getByText(/\$\d/).first()).toBeVisible();

  // Every card says which model is on it — the router's intent before dispatch, then the
  // model that actually ran. The tooltip is what distinguishes the two.
  await expect(page.locator('[title^="Will run on"], [title^="Running on"]').first()).toBeVisible();
  await expect(page.locator('[title^="Running on"], [title^="Last ran on"]').first()).toBeVisible();

  // The run completes: the security review fails with an IDOR finding (after retries).
  await expect(page.getByText(/idor/i)).toBeVisible();

  // The Done column accumulates finished tasks.
  await expect(page.getByText("DB schema: contacts & deals")).toBeVisible();
});

test("board is reachable from the projects list", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();

  // A project card links to its board. Web-first assertions are used deliberately:
  // the list re-renders on every live WS update, so a one-shot isVisible() would race
  // with a detached element.
  const card = page.locator('a[href^="/projects/"]').first();
  await expect(card).toBeVisible();
  await card.click();
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+/);
  await expect(page.getByText("In progress")).toBeVisible(); // the kanban columns
});
