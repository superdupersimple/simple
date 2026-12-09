import { defineConfig } from "wxt";

export default defineConfig({
  srcDir: "src",
  modules: ["@wxt-dev/module-react"],
  transformManifest(manifest) {
    // Side panel replaces popup for toolbar clicks (#54).
    // WXT auto-sets default_popup from the popup entrypoint — remove it
    // so setPanelBehavior({ openPanelOnActionClick: true }) works.
    // The popup.html still exists for fallback approval windows.
    if (manifest.action) {
      delete (manifest.action as Record<string, unknown>).default_popup;
    }
  },
  manifest: {
    name: "Simple",
    description: "A friendly dollar wallet",
    permissions: ["storage", "alarms", "sidePanel"],
    side_panel: {
      default_path: "sidepanel.html",
    },
    host_permissions: [
      "https://brale.network/*",
      "https://relay.superdupersimple.com/*",
      "https://directory.superdupersimple.com/*",
      "https://api.superdupersimple.com/*",
      "https://rpc.radiustech.xyz/*",
      "https://mainnet.base.org/*",
      "https://swap.stablecoin.xyz/*",
      "https://settle.superdupersimple.com/*",
      // ── Post-quantum testnet (opt-in) ──
      "https://relay-test.superdupersimple.com/*",
      "https://directory-test.superdupersimple.com/*",
      "https://api-test.superdupersimple.com/*",
      "https://settle-test.superdupersimple.com/*",
      "https://rpc.testnet.radiustech.xyz/*",
      "https://sepolia.base.org/*",
      "https://base-sepolia-rpc.publicnode.com/*",
      "https://better-intents-ui-testnet.stablecoinxyz.workers.dev/*",
    ],
    action: {
      // No default_popup — side panel opens on click via setPanelBehavior (#54)
      // Popup entrypoint kept as fallback for approval windows
      default_icon: {
        "16": "icon/16.png",
        "32": "icon/32.png",
        "48": "icon/48.png",
        "128": "icon/128.png",
      },
    },
    content_security_policy: {
      extension_pages: "script-src 'self'; object-src 'none'; connect-src 'self' https://relay.superdupersimple.com https://directory.superdupersimple.com https://api.superdupersimple.com https://settle.superdupersimple.com https://rpc.radiustech.xyz https://mainnet.base.org https://base-rpc.publicnode.com https://swap.stablecoin.xyz https://brale.network https://relay-test.superdupersimple.com https://directory-test.superdupersimple.com https://api-test.superdupersimple.com https://settle-test.superdupersimple.com https://rpc.testnet.radiustech.xyz https://sepolia.base.org https://base-sepolia-rpc.publicnode.com https://better-intents-ui-testnet.stablecoinxyz.workers.dev;",
    },
    web_accessible_resources: [
      {
        resources: ["inpage.js"],
        matches: ["<all_urls>"],
      },
    ],
  },
  vite: () => ({
    esbuild: {
      // Strip console.log/info/debug from production builds (M3 fix).
      // console.warn and console.error are preserved.
      pure: process.env.NODE_ENV === "production"
        ? ["console.log", "console.info", "console.debug"]
        : undefined,
    },
  }),
});
