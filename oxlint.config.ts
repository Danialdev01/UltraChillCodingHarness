import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

/**
 * Cloudflare's shared Oxlint preset (https://github.com/cloudflare/oxlint-config),
 * type-aware through tsrs. `pnpm lint` runs it; CI runs it after the type checks,
 * which it does not replace.
 *
 * Adopted as the preset's migration guide asks
 * (node_modules/@cloudflare/oxlint-config/skills/migrate-oxlint-config/SKILL.md):
 * every rule that failed on adoption is off below, so the baseline passes. Take
 * them on one at a time: remove a line, run `pnpm lint`, fix the findings or
 * keep the rule off with the reason beside it.
 */
/** Rules failing when the preset was adopted (2026-12-09), with how many findings each had. */
export const failingOnAdoption = {
  "array-callback-return": "off", // 3
  "curly": "off", // 9917
  "eqeqeq": "off", // 41
  "no-console": "off", // 88
  "no-control-regex": "off", // 15
  "no-empty": "off", // 19
  "no-fallthrough": "off", // 1
  "no-promise-executor-return": "off", // 222
  "no-regex-spaces": "off", // 4
  "no-unsafe-optional-chaining": "off", // 1
  "no-unused-expressions": "off", // 3
  "no-unused-private-class-members": "off", // 1
  "no-unused-vars": "off", // 29
  "no-useless-assignment": "off", // 7
  "no-useless-escape": "off", // 15
  "prefer-const": "off", // 2
  "prefer-object-has-own": "off", // 1
  "preserve-caught-error": "off", // 11
  "@nkzw/no-instanceof": "off", // 74
  "import/consistent-type-specifier-style": "off", // 1402
  "import/export": "off", // 1
  "import/no-namespace": "off", // 329
  "oxc/no-accumulating-spread": "off", // 2
  "quality/no-array-filter-map": "off", // 46
  "quality/no-chained-type-assertions": "off", // 158
  "quality/no-conditional-empty-object-spread": "off", // 836
  "quality/no-known-value-widening": "off", // 336
  "quality/no-object-parameters": "off", // 47
  "quality/no-unknown-returns": "off", // 75
  "quality/no-unsafe-dictionary-type": "off", // 356
  "react/button-has-type": "off", // 1
  "react/immutability": "off", // 8
  "react/jsx-no-target-blank": "off", // 2
  "react/no-unescaped-entities": "off", // 4
  "react/preserve-manual-memoization": "off", // 1
  "react/purity": "off", // 11
  "react/refs": "off", // 88
  "react/set-state-in-effect": "off", // 170
  "react/static-components": "off", // 1
  "react-hooks/exhaustive-deps": "off", // 18
  "typescript/array-type": "off", // 3766
  "typescript/await-thenable": "off", // 1
  "typescript/consistent-type-imports": "off", // 22
  "typescript/no-explicit-any": "off", // 70
  "typescript/no-floating-promises": "off", // 13
  "typescript/no-import-type-side-effects": "off", // 1
  "typescript/no-misused-promises": "off", // 83
  "typescript/no-misused-spread": "off", // 14
  "typescript/no-non-null-assertion": "off", // 1085
  "typescript/no-unnecessary-type-assertion": "off", // 245
  "typescript/no-unsafe-argument": "off", // 97
  "typescript/no-unsafe-assignment": "off", // 97
  "typescript/no-unsafe-call": "off", // 95
  "typescript/no-unsafe-member-access": "off", // 155
  "typescript/no-unsafe-return": "off", // 48
  "typescript/no-unsafe-type-assertion": "off", // 1457
  "typescript/only-throw-error": "off", // 2
  "typescript/require-array-sort-compare": "off", // 5
  "typescript/return-await": "off", // 75
  "typescript/switch-exhaustiveness-check": "off", // 8
  "typescript/unbound-method": "off", // 151
  "typescript/use-unknown-in-catch-callback-variable": "off", // 96
  "unicorn/catch-error-name": "off", // 256
  "unicorn/consistent-function-scoping": "off", // 359
  "unicorn/no-array-fill-with-reference-type": "off", // 3
  "unicorn/no-hex-escape": "off", // 100
  "unicorn/no-unnecessary-slice-end": "off", // 1
  "unicorn/no-useless-promise-resolve-reject": "off", // 1
  "unicorn/no-useless-spread": "off", // 34
  "unicorn/numeric-separators-style": "off", // 518
  "unicorn/prefer-array-some": "off", // 2
  "unicorn/prefer-at": "off", // 18
  "unicorn/prefer-dom-node-append": "off", // 10
  "unicorn/prefer-import-meta-properties": "off", // 14
  "unicorn/prefer-native-coercion-functions": "off", // 4
  "unicorn/prefer-number-properties": "off", // 24
  "unicorn/prefer-optional-catch-binding": "off", // 1
  "unicorn/prefer-set-has": "off", // 9
  "unicorn/prefer-single-call": "off", // 116
  "unicorn/prefer-string-raw": "off", // 66
  "unicorn/prefer-string-replace-all": "off", // 318
  "unicorn/prefer-structured-clone": "off", // 1
  "unicorn/prefer-top-level-await": "off", // 19
  "unicorn/text-encoding-identifier-case": "off", // 1
} as const;

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  // Off with the rules above: their existing disable comments read as unused
  // until those rules are back on. Restore the preset's "error" with them.
  options: { ...cloudflare.options, reportUnusedDisableDirectives: "off" },
  ignorePatterns: [
    ...cloudflare.ignorePatterns,
    // Build output, caches and per-session scratch: nothing written by hand.
  "**/dist/**",
  "**/.next/**",
  "**/.next-*/**",
  "**/coverage/**",
  "**/test-results/**",
  "**/playwright-report/**",
  "**/load-out/**",
  ".dev-data/**",
  ".agent/**",
  "apps/web/next-env.d.ts",
  ],
  rules: process.env.UCCH_LINT_DEBT ? {} : { ...failingOnAdoption },
  overrides: process.env.UCCH_LINT_DEBT ? [] : [
    // The preset's TypeScript override turns these back on; off again until they are taken on.
    {
      files: ["**/*.{ts,tsx,mts,cts}"],
      rules: {
        "typescript/no-floating-promises": "off",
        "typescript/only-throw-error": "off",
      },
    },
  ],
});
