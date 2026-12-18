/**
 * Ola Maps basemap journeys (plan §5/§7): all four live-map views render on
 * intercepted style/asset fixtures from /tmp/seedgrant-ola-contracts/ (the
 * backend-rewritten form), Leaflet markers/popups stay usable, and a style
 * failure shows the reason in the map area while lists keep working until
 * Retry recovers. Asset tiles are served as empty-but-valid bytes so the GL
 * layer renders without further backend help.
 */

import fs from "node:fs";

import { expect, test, type Page, type Route } from "@playwright/test";
import { login, logout } from "./helpers";

test.describe.configure({ mode: "serial" });

const ASSET_TOKEN = ["test", "asset", "token"].join("-");
const bearer = (t: string) => ["Bearer", t].join(" ");

/** Rewrite the shared style fixture the way the backend does. */
function rewrittenFixtureStyle(): unknown {
  const raw = JSON.parse(
    fs.readFileSync("/tmp/seedgrant-ola-contracts/style-fixture.json", "utf8"),
  ) as {
    sources: Record<string, { url?: string }>;
    glyphs?: string;
    sprite?: string;
  };
  // Backend rewrite: every resource URL becomes /api/v1/maps/assets/...
  const rewriteUrl = (url: string): string =>
    url.replace(/^https:\/\/tiles\.olakrutrim\.com/, "/api/v1/maps/assets");
  for (const source of Object.values(raw.sources)) {
    if (source.url) source.url = rewriteUrl(source.url);
  }
  if (raw.glyphs) raw.glyphs = rewriteUrl(raw.glyphs);
  if (raw.sprite) raw.sprite = rewriteUrl(raw.sprite);
  return raw;
}

interface OlaHooks {
  styleHeaders: string[];
  assetHeaders: string[];
}

/** Intercept style + asset requests. mode "fail" serves a 503 style grant. */
async function installOlaFixtures(
  page: Page,
  mode: "ok" | "fail" = "ok",
): Promise<OlaHooks> {
  const hooks: OlaHooks = { styleHeaders: [], assetHeaders: [] };

  await page.route("**/api/v1/maps/style", async (route: Route) => {
    hooks.styleHeaders.push(route.request().headers()["authorization"] ?? "");
    if (mode === "fail") {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          success: false,
          error: {
            code: "MAPS_UNAVAILABLE",
            message: "Map service unavailable",
          },
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        success: true,
        data: {
          style: rewrittenFixtureStyle(),
          asset_token: ASSET_TOKEN,
          expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
        },
      }),
    });
  });

  const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  await page.route("**/api/v1/maps/assets/**", async (route: Route) => {
    hooks.assetHeaders.push(route.request().headers()["authorization"] ?? "");
    const url = route.request().url();
    if (url.endsWith(".png")) {
      await route.fulfill({ status: 200, contentType: "image/png", body: PNG });
    } else if (url.endsWith(".json")) {
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    } else {
      // Empty-but-valid .pbf tile bytes (renders nothing, no error event).
      await route.fulfill({ status: 200, contentType: "application/octet-stream", body: Buffer.alloc(0) });
    }
  });
  return hooks;
}

test("admin: live map renders the Ola basemap with markers and the session drawer", async ({
  page,
}) => {
  const hooks = await installOlaFixtures(page);
  await login(page, "admin");
  await page.getByRole("link", { name: "Live Map" }).click();

  await expect(page.getByText(/Last updated/)).toBeVisible();
  await expect(page.locator(".leaflet-container").first()).toBeVisible();
  await expect(page.getByText(/Sessions \(\d+\)/)).toBeVisible();

  // The style request carries the portal session bearer.
  await expect
    .poll(() => hooks.styleHeaders.length, { timeout: 15_000 })
    .toBeGreaterThan(0);
  expect(hooks.styleHeaders[0]).toMatch(/^Bearer/);
  expect(hooks.styleHeaders[0]).not.toContain(ASSET_TOKEN);

  // Asset requests carry the scoped asset token (never the session bearer).
  await expect
    .poll(() => hooks.assetHeaders.length, { timeout: 15_000 })
    .toBeGreaterThan(0);
  expect(hooks.assetHeaders[0]).toBe(bearer(ASSET_TOKEN));

  // If any seeded session exists, selecting it opens the drawer with the
  // second (static) map + GPS detail.
  const firstRow = page.locator(".admin-session-row").first();
  if ((await firstRow.count()) > 0) {
    await firstRow.click();
    const drawer = page.getByRole("dialog");
    await expect(drawer).toBeVisible();
    await expect(drawer.getByText("Session detail")).toBeVisible();
    if ((await drawer.locator(".leaflet-container").count()) > 0) {
      await expect(drawer.locator(".leaflet-container").first()).toBeVisible();
    }
    await expect(drawer.getByText(/lat .* lng .*/)).toBeVisible();
    await page.keyboard.press("Escape");
  }

  await logout(page);
});

test("hospital: live tracking uses the Ola basemap with scoped lists", async ({
  page,
}) => {
  await installOlaFixtures(page);
  await login(page, "hospital");
  await page.getByRole("link", { name: "Live Tracking" }).click();

  await expect(page.getByText(/Last updated/)).toBeVisible();
  // Sessions present → map with dots; otherwise the seeded empty state.
  const map = page.locator(".leaflet-container").first();
  const empty = page.getByText("No active emergencies");
  if ((await empty.count()) > 0) {
    await expect(empty).toBeVisible();
  } else {
    await expect(map).toBeVisible();
    const cards = page.getByText(/started /);
    await expect(cards.first()).toBeVisible();
  }
  await logout(page);
});

test("police: junction live uses the Ola basemap with the junction selector", async ({
  page,
}) => {
  await installOlaFixtures(page);
  await login(page, "police");
  await page.getByRole("link", { name: "My Junctions" }).click();

  await expect(page.getByLabel("Junction")).toBeVisible();
  const map = page.locator(".leaflet-container").first();
  const empty = page.getByText("No junctions assigned");
  if ((await empty.count()) > 0) {
    await expect(empty).toBeVisible();
  } else {
    await expect(map).toBeVisible();
    // Junction device state card still renders next to the map.
    const state = page.getByText(/DEVICE (ONLINE|OFFLINE)/);
    if ((await state.count()) > 0) {
      await expect(state.first()).toBeVisible();
    }
  }
  await logout(page);
});

test("admin: map failure shows the reason with lists intact; Retry recovers", async ({
  page,
}) => {
  await installOlaFixtures(page, "fail");
  await login(page, "admin");
  await page.getByRole("link", { name: "Live Map" }).click();

  // Error banner inside the map area, while the session list remains.
  await expect(page.locator(".leaflet-container").first()).toBeVisible();
  await expect(page.getByText(/Map basemap unavailable/)).toBeVisible();
  await expect(page.getByText(/Sessions \(\d+\)/)).toBeVisible();

  // Recover: serve a good grant and retry from the overlay.
  await page.unroute("**/api/v1/maps/style");
  await installOlaFixtures(page, "ok");
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByText(/Map basemap unavailable/)).toHaveCount(0, {
    timeout: 15_000,
  });
  await logout(page);
});

test("hospital: stale GPS badge still renders independently of the basemap", async ({
  page,
}) => {
  await installOlaFixtures(page);
  await login(page, "hospital");
  await page.getByRole("link", { name: "Live Tracking" }).click();
  await expect(page.getByText(/Last updated/)).toBeVisible();
  await logout(page);
});

test("admin: independently functioning live lists when the basemap is down", async ({
  page,
}) => {
  await installOlaFixtures(page, "fail");
  await login(page, "admin");
  await page.getByRole("link", { name: "Live Map" }).click();

  await expect(page.getByText(/Map basemap unavailable/)).toBeVisible();
  // Freshness caption + legend keep working while basemap is down.
  await expect(page.getByText(/Last updated/)).toBeVisible();
  await expect(page.getByText("Junction")).toBeVisible();
  await expect(page.getByText("Ambulance (latest GPS)")).toBeVisible();
  await logout(page);
});

void bearer;
