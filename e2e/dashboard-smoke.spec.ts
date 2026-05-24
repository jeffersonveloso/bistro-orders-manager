import { expect, test } from "@playwright/test";

import { loginThroughAccess } from "@/e2e/support/access";
import { testKitchenIds } from "@/src/test/kitchen-test-ids";

test("loads the dashboard and blocks cross-area shortcuts through canonical redirects", async ({
  page,
}) => {
  await loginThroughAccess(page, {
    areaId: "kitchen-1",
    pin: "1111",
  });

  await expect(page).toHaveURL(/\/$/);

  await expect(
    page.getByRole("heading", { name: "Sync board para duas cozinhas" }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "Cozinha 1" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Cozinha 2" })).toBeVisible();
  await expect(page.getByText("Pedidos ativos")).toBeVisible();
  await expect(page.getByText("Parcialmente prontos")).toBeVisible();
  await expect(page.getByText("Prontos para servir")).toBeVisible();
  await expect(page.locator('a[href="/salon"]')).toHaveCount(0);
  await expect(page.locator('a[href="/catalog"]')).toHaveCount(1);

  await page.goto(`/orders/order_anota-101?kitchen=${testKitchenIds.kitchen1}`);

  await expect(page).toHaveURL(
    new RegExp(`/orders/order_anota-101\\?kitchen=${testKitchenIds.kitchen1}$`),
  );
  await expect(page.getByTestId("focus-kitchen-name")).toHaveText("Cozinha 1");
  await expect(page.getByTestId("other-kitchen-panel")).toContainText(
    "Cozinha 2",
  );
});
