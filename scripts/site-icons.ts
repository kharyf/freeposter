// Writes the redirect page's icons from the same drawing as the desktop app's (scripts/icon.ts), so the favicon,
// the site's logo and the app icon uploaded to TikTok's Basic Info are one image. Run after changing the icon:
//   node scripts/site-icons.ts
import { copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { iconIco, iconPng, squareIconPng } from "./icon.ts";

const root = join(import.meta.dirname, "..");
const out = join(root, "redirect-page");
writeFileSync(join(out, "favicon.ico"), iconIco());
writeFileSync(join(out, "icon.png"), squareIconPng(1024)); // TikTok's app icon: 1024×1024 PNG, straight corners (its review refuses rounded ones)
writeFileSync(join(out, "apple-touch-icon.png"), iconPng(180));
copyFileSync(join(root, "docs", "assets", "icon.svg"), join(out, "icon.svg"));
