/**
 * Correctness rules only (no formatting or style).
 *
 * TS and TSX are parsed with Babel because typescript-eslint does not support TypeScript 7 (its peer range ends
 * below 6.1). So there are no TypeScript-specific rules here; `npm run typecheck` covers types. Revisit when
 * typescript-eslint supports the project's TypeScript version.
 */
import babelParser from "@babel/eslint-parser";
import js from "@eslint/js";
import nextPlugin from "@next/eslint-plugin-next";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";

function babelParserOptions(plugins = []) {
  return {
    requireConfigFile: false,
    // Not `configFile: false` as well: with both off the parser takes a shortcut that ignores presets.
    babelOptions: { babelrc: false, presets: ["@babel/preset-typescript"], parserOpts: { plugins } }
  };
}

export default [
  { ignores: [".next/**", "node_modules/**", "dist/**", "screens/**", "next-env.d.ts"] },
  js.configs.recommended,
  {
    files: ["**/*.{js,mjs,cjs}"],
    languageOptions: { globals: globals.node }
  },
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: { parser: babelParser, parserOptions: babelParserOptions() },
    rules: {
      // Both misreport on types (type-only names, parameter names in type signatures); tsc checks undefined names.
      "no-undef": "off",
      "no-unused-vars": "off"
    }
  },
  {
    files: ["**/*.tsx"],
    languageOptions: { parserOptions: babelParserOptions(["jsx"]) }
  },
  {
    // The control characters in this code's regexes are intended: it strips terminal codes and rejects such input.
    rules: { "no-control-regex": "off" }
  },
  {
    files: ["**/*.{js,mjs,cjs,ts,tsx}"],
    plugins: { "react-hooks": reactHooks, "@next/next": nextPlugin },
    rules: {
      ...nextPlugin.configs.recommended.rules,
      ...nextPlugin.configs["core-web-vitals"].rules,
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error"
    }
  }
];
