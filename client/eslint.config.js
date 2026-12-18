const { defineConfig } = require("eslint/config");
const expoConfig = require("eslint-config-expo/flat");
module.exports = defineConfig([
  expoConfig,
  {
    ignores: [
      "dist/**",
      ".expo/**",
      "test-results/**",
      "playwright-report/**",
      "services/mapDocument.generated.ts",
      "scripts/map-renderer.entry.js",
    ],
  },
]);
