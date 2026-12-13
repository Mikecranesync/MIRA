import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    // Node loads this local fixture synchronously with --require before the Hub starts.
    files: ["tests/local-fixtures/magic-link-return/mail-capture.cjs"],
    rules: {
      "@typescript-eslint/no-require-imports": ["error", { allow: ["^node:(?:fs|http|net|dns|dgram)$"] }],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
