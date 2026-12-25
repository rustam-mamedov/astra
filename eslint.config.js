import js from "@eslint/js";
import { createTypeScriptImportResolver } from "eslint-import-resolver-typescript";
import importX from "eslint-plugin-import-x";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import globals from "globals";
import tseslint from "typescript-eslint";

/** Money never goes through floats. Applied to shared and to the money modules of the backend. */
const noFloatMoney = {
  "no-restricted-globals": ["error", { name: "parseFloat", message: "Money is parsed with parseDec." }],
  "no-restricted-properties": [
    "error",
    { object: "Number", property: "parseFloat", message: "Money is parsed with parseDec." },
    { object: "Math", property: "round", message: "Use divRound / roundToTick / roundSize." },
  ],
  "no-restricted-syntax": [
    "error",
    {
      selector: "CallExpression[callee.property.name='toFixed']",
      message: "Use formatDec.",
    },
  ],
};

export default tseslint.config(
  { ignores: ["**/dist", "**/build-bench", "**/node_modules", "**/*.d.ts", ".claude/**"] },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ["**/*.{ts,tsx}"],
    languageOptions: { ecmaVersion: 2024 },
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
    },
  },
  {
    files: ["apps/frontend/**/*.{ts,tsx}"],
    languageOptions: { globals: globals.browser },
    plugins: { "react-hooks": reactHooks, "react-refresh": reactRefresh },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "react-refresh/only-export-components": ["warn", { allowConstantExport: true }],
    },
  },
  {
    // Shared components colocate their hooks and helpers (shadcn primitives export variants too).
    files: ["apps/frontend/src/components/**/*.tsx", "apps/frontend/src/app/**/*.tsx"],
    rules: { "react-refresh/only-export-components": "off" },
  },
  {
    files: ["apps/backend/**/*.ts"],
    languageOptions: {
      globals: globals.node,
      // Nest DI reads constructor parameter types at runtime: with these flags `consistent-type-imports`
      // keeps value imports of injected classes instead of turning them into `import type`.
      parserOptions: { emitDecoratorMetadata: true, experimentalDecorators: true },
    },
    plugins: { "import-x": importX },
    settings: {
      "import-x/extensions": [".ts", ".js"],
      "import-x/parsers": { "@typescript-eslint/parser": [".ts"] },
      "import-x/resolver-next": [createTypeScriptImportResolver({ project: "apps/backend/tsconfig.json" })],
    },
    rules: {
      "import-x/no-cycle": ["error", { ignoreExternal: true }],
    },
  },
  {
    files: [
      "packages/shared/src/**/*.ts",
      "apps/backend/src/**/{accounting,risk,execution,fills,venues,decimal}/**/*.ts",
      "apps/backend/src/**/decimal*.ts",
      "apps/backend/src/strategies/**/*.ts",
    ],
    rules: noFloatMoney,
  },
  {
    // The strategy test harness is for tests only.
    files: ["apps/backend/src/**/*.ts"],
    ignores: ["apps/backend/src/**/*.test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [{ group: ["**/strategy-sdk/testing.js"], message: "The strategy harness is for tests only." }] },
      ],
    },
  },
  {
    // A strategy sees the platform only through the SDK barrel and `@astra/shared` (plus the data
    // files of its own version directory). `registry.ts` wires the versions together.
    files: ["apps/backend/src/strategies/**/*.ts"],
    ignores: ["apps/backend/src/strategies/registry.ts", "apps/backend/src/strategies/**/*.test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^(?!@astra/shared$|\\.\\./\\.\\./\\.\\./engine/strategy-sdk/index\\.js$|\\./[\\w.-]+\\.js$)",
              message: "Strategies import only ../../../engine/strategy-sdk/index.js, @astra/shared and ./<file>.js.",
            },
          ],
        },
      ],
    },
  },
);
