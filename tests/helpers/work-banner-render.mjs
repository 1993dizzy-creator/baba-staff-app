import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import ts from "typescript";
import { workBannerText } from "../../lib/text/work-banner.ts";

function load(file, modules) {
  const mod = { exports: {} };
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022,
  } });
  new Function("require", "module", "exports", outputText)(key => {
    assert.ok(key in modules, key);
    return modules[key];
  }, mod, mod.exports);
  return mod.exports;
}

const base = {
  react: React, "react/jsx-runtime": jsxRuntime,
  "@/lib/text/work-banner": { workBannerText },
  "./WorkBanner.module.css": { default: new Proxy({}, { get: (_, key) => key }) },
};
const banner = load("components/work-banner/WorkBanner.tsx", base);
const group = load("components/work-banner/WorkBannerGroup.tsx", { ...base, "./WorkBanner": banner });
export const bannerScope = "fixture-work-scope";
export const bannerModules = {
  "@/components/work-banner/WorkBanner": banner,
  "@/components/work-banner/WorkBannerGroup": group,
  "@/lib/auth/work-banner-scope": {
    readWorkBannerScope: () => bannerScope,
    useWorkBannerScope: () => bannerScope,
  },
};
