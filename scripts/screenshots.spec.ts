import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "@playwright/test";

// One README screenshot per preview stub, in both themes, at 2x.
// `_styles.css` is dark by default; `<html class="light">` switches it.
const root = path.resolve(__dirname, "..");
const shots = [
  { stub: "sidebar.html", out: "sidebar-connected", width: 320 },
  { stub: "sidebar-stuck.html", out: "sidebar-stuck", width: 320 },
  { stub: "sidebar-fatigued.html", out: "sidebar-fatigued", width: 320 },
  { stub: "sidebar-low-focus.html", out: "sidebar-low-focus", width: 320 },
  { stub: "sidebar-disconnected.html", out: "sidebar-disconnected", width: 320 },
  { stub: "statusbar.html", out: "statusbar", width: 1100 },
];

test.use({ deviceScaleFactor: 2 });

for (const { stub, out, width } of shots) {
  for (const theme of ["dark", "light"] as const) {
    test(`${out}-${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 100 });
      await page.goto(pathToFileURL(path.join(root, "media/preview", stub)).href);
      if (theme === "light") await page.evaluate(() => document.documentElement.classList.add("light"));
      await page.screenshot({ path: path.join(root, "media/screenshots", `${out}-${theme}.png`), fullPage: true });
    });
  }
}
