import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

// Same isolated React DOM approach as login-keeping-browser.mjs: actual page,
// fixture contexts and deferred transport, no Next server or production data.
// strict: development React inside StrictMode, as `next dev` renders the app (every effect runs twice on mount).
export async function maintenanceFixture(pagePath, extraStubs = {}, { exportName = 'default', css = '', strict = false } = {}) {
  const require = createRequire(import.meta.url);
  const modules = [], ids = new Map();
  const stubs = {
    'next/link': 'module.exports=({children,...props})=>require("react").createElement("a",props,children);',
    'next/navigation': `const React=require('react');
      exports.useRouter=()=>window.qa.router;
      exports.usePathname=()=>window.qa.pathname;
      exports.useSearchParams=()=>{const [query,setQuery]=React.useState(window.qa.query);window.qa.setQuery=setQuery;return React.useMemo(()=>new URLSearchParams(query),[query]);};`,
    '@/lib/language-context': 'exports.useLanguage=()=>({lang:window.qa.lang});',
    './WorkBanner.module.css': 'module.exports=new Proxy({}, { get: (_, key) => key === "__esModule" ? false : key });',
    './LoadingState.module.css': 'module.exports=new Proxy({}, { get: (_, key) => key === "__esModule" ? false : key });',
    '@/lib/styles/ui': 'exports.ui={};',
    '@/components/bar/keeping/KeepingBasics': `const React=require('react');exports.KeepingSkeleton=()=>null;
      exports.KeepingListCard=({item})=>React.createElement('div',{'data-item':item.id},item.id);`,
    '@/components/bar/keeping/KeepingUi': 'exports.primaryButtonStyle={};exports.secondaryButtonStyle={};',
    '@/lib/bar/client-auth': 'exports.fetchBarApi=(...args)=>window.qa.fetch(...args);exports.handleBarApiUnauthorized=async()=>false;',
    ...extraStubs,
  };
  function add(name, parent = import.meta.url) {
    const resolver = createRequire(parent);
    const parentUrl = parent.startsWith('file:') ? parent : pathToFileURL(parent);
    const sourcePath = name.startsWith('@/') ? new URL('../'+name.slice(2),import.meta.url) : new URL(name,parentUrl);
    const file = name in stubs ? name : name.startsWith('@/') || name.startsWith('.')
      ? ['','.ts','.tsx','/index.ts'].map(ext=>fileURLToPath(new URL(sourcePath.href+ext))).find(file=>existsSync(file) && /\.(m?js|tsx?)$/.test(file))
      : resolver.resolve(name);
    assert.ok(file,`fixture cannot resolve ${name}`);
    if (ids.has(file)) return ids.get(file);
    const id = modules.length; ids.set(file, id); modules.push('');
    let code = file in stubs ? stubs[file] : readFileSync(file, 'utf8');
    if (/\.tsx?$/.test(file)) code = ts.transpileModule(code, {compilerOptions:{
      module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022, jsx:ts.JsxEmit.ReactJSX, esModuleInterop:true,
    }}).outputText;
    code = code.replace(/require\(["']([^"']+)["']\)/g, (_, dep) => `load(${add(dep, file in stubs ? import.meta.url : file)})`);
    modules[id] = `function(module,exports,load){${code}\n}`;
    return id;
  }
  const react = add('react'), dom = add('react-dom/client'), component = add('../' + pagePath);
  const bundle = `const process={env:{NODE_ENV:'${strict ? 'development' : 'production'}'}},modules=[${modules.join(',')}],cache={};
    function load(id){if(!cache[id]){const m=cache[id]={exports:{}};modules[id](m,m.exports,load);}return cache[id].exports;}
    const React=load(${react}),root=load(${dom}).createRoot(document.getElementById('root'));
    window.qa={lang:'ko',pathname:'/',query:'',requests:[],router:{replace:path=>{
      window.qa.query=path.split('?')[1]||'';window.qa.setQuery?.(window.qa.query);
    }}};
    window.qa.fetch=(url,init)=>new Promise((resolve,reject)=>window.qa.requests.push({url,init,resolve,reject}));
    const page=props=>React.createElement(load(${component})[${JSON.stringify(exportName)}],props);
    window.mount=props=>root.render(${strict ? 'React.createElement(React.StrictMode,null,page(props))' : 'page(props)'});
    window.leave=()=>root.render(null);
    window.unmount=()=>root.unmount();`;
  const server = createServer((req,res) => {
    res.setHeader('Content-Type', req.url === '/fixture.js' ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8');
    res.end(req.url === '/fixture.js' ? bundle : '<meta name="viewport" content="width=device-width"><style>' + css + '</style><div id="root"></div><script src="/fixture.js"></script>');
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  let browser;
  try {
    const {chromium} = require(process.env.PLAYWRIGHT_MODULE_PATH);
    browser = await chromium.launch({headless:true, executablePath:process.env.QA_BROWSER_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'});
    const page = await browser.newPage(); page.setDefaultTimeout(4000);
    const errors=[]; page.on('pageerror',error=>errors.push(error.message));
    await page.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort());
    const base=`http://127.0.0.1:${server.address().port}`;
    await page.goto(base);
    return {page, async close(){await browser.close();await new Promise(resolve=>server.close(resolve));assert.deepEqual(errors,[]);}};
  } catch(error) {
    await browser?.close(); await new Promise(resolve=>server.close(resolve)); throw error;
  }
}

/** The parts that tell same-named employees apart: 75-80 % of the name's size, Medium, right behind a name that keeps its own style. */
export async function assertNameMarks(page, names, where) {
  const marks = await page.evaluate(() => [...document.querySelectorAll('span[style*="0.78em"]')].filter(n => n.getClientRects().length).map(n => {
    const mark = getComputedStyle(n), name = getComputedStyle(n.parentElement), box = n.getBoundingClientRect();
    return { name: n.previousSibling.textContent.replace(/^\d+\. /, '') + n.textContent, ratio: parseFloat(mark.fontSize) / parseFloat(name.fontSize), weight: mark.fontWeight, inside: box.left >= 0 && box.right <= innerWidth };
  }));
  assert.deepEqual([...new Set(marks.map(mark => mark.name))].sort(), [...names].sort(), `${where}: only the marked names`);
  for (const { name, ratio, weight, inside } of marks) assert.ok(ratio >= 0.75 && ratio <= 0.8 && weight === '500' && inside, `${where}: ${name} ${ratio} ${weight} ${inside}`);
}

export const attendanceStubs = {
  '@/components/Container': 'module.exports=({children})=>children;',
  '@/components/LoadingState': 'module.exports=()=>null;',
  '@/components/SubNav': 'module.exports=()=>null;',
  '@/lib/navigation/attendance-tabs': 'exports.getAttendanceTabs=()=>[];',
  '@/lib/supabase/auth': 'exports.getUser=()=>({id:99,role:"owner"});exports.isAdmin=user=>user?.role==="owner";',
  '@/lib/common/business-time': 'exports.getBusinessDate=()=>"2026-10-01";',
  '@/components/employee/EmployeeNameWithLevel': 'module.exports=({name})=>name;',
  '@/components/attendance/AttendancePerfectScoreBadge': 'module.exports=()=>null;',
  '@/components/attendance/useMonthlyAttendanceSummary': 'exports.useMonthlyAttendanceSummary=()=>new Map();',
};
