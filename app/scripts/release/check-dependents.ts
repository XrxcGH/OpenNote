// Checks that each Windows exe of a release starts on a clean Windows 10 or 11 PC. Such a PC has no Visual C++
// Redistributable, so an exe that imports MSVCP140.dll or VCRUNTIME140.dll stops before it opens a window. The
// release build links the C and C++ runtimes into each exe, and this check fails when a DLL that Windows lacks
// comes back.
//
// It reads the DLL list with dumpbin /dependents, which it finds with vswhere.
// Usage: node app/scripts/release/check-dependents.ts <exe> [<exe> ...]
// Set DUMPBIN to the path of dumpbin.exe to skip the search.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * DLLs that every Windows 10 and 11 PC has, in lowercase. The api-ms-win-* names, which include the Universal C
 * runtime, are allowed apart from this list. DirectML, Direct3D 12, and DXGI ship with Windows 10 version 1903 and
 * later.
 */
export const SYSTEM_DLLS: ReadonlySet<string> = new Set([
  'advapi32.dll',
  'avrt.dll',
  'bcrypt.dll',
  'bcryptprimitives.dll',
  'cfgmgr32.dll',
  'combase.dll',
  'comctl32.dll',
  'comdlg32.dll',
  'crypt32.dll',
  'd2d1.dll',
  'd3d11.dll',
  'd3d12.dll',
  'd3dcompiler_47.dll',
  'dbghelp.dll',
  'dcomp.dll',
  'directml.dll',
  'dwmapi.dll',
  'dwrite.dll',
  'dxcore.dll',
  'dxgi.dll',
  'gdi32.dll',
  'hid.dll',
  'imm32.dll',
  'iphlpapi.dll',
  'kernel32.dll',
  'ksuser.dll',
  'mf.dll',
  'mfplat.dll',
  'mfreadwrite.dll',
  'mmdevapi.dll',
  'msimg32.dll',
  'ncrypt.dll',
  'netapi32.dll',
  'ntdll.dll',
  'ole32.dll',
  'oleacc.dll',
  'oleaut32.dll',
  'opengl32.dll',
  'powrprof.dll',
  'propsys.dll',
  'prntvpt.dll',
  'psapi.dll',
  'rpcrt4.dll',
  'secur32.dll',
  'setupapi.dll',
  'shcore.dll',
  'shell32.dll',
  'shlwapi.dll',
  'ucrtbase.dll',
  'uiautomationcore.dll',
  'user32.dll',
  'userenv.dll',
  'uxtheme.dll',
  'version.dll',
  'windows.data.pdf.dll',
  'windowscodecs.dll',
  'winhttp.dll',
  'wininet.dll',
  'winmm.dll',
  'winspool.drv',
  'wintrust.dll',
  'ws2_32.dll',
  'wtsapi32.dll',
]);

/** The Visual C++ runtime: MSVCP140.dll, VCRUNTIME140_1.dll, the OpenMP runtime, and their older versions. */
const VISUAL_CPP_RUNTIME = /^(msvcp|vcruntime|vcomp|concrt|msvcr|vccorlib)\d/i;

/** The headings above the DLL lists in dumpbin's output: one for load-time DLLs, one for delay-loaded DLLs. */
const LIST_HEADING = /^\s*Image has the following (delay load )?dependencies:\s*$/;

/**
 * The DLLs that `dumpbin /dependents` lists for an exe, load-time and delay-loaded, each once. A delay-loaded DLL
 * counts too, because the exe fails when it first calls into a missing one.
 */
export function parseDependents(output: string): string[] {
  const found = new Map<string, string>();
  let inList = false;
  for (const line of output.split(/\r?\n/)) {
    if (LIST_HEADING.test(line)) inList = true;
    else if (/^\s*Summary\s*$/.test(line)) inList = false;
    else if (inList && /^\s+\S+\.(dll|drv)\s*$/i.test(line)) {
      const name = line.trim();
      if (!found.has(name.toLowerCase())) found.set(name.toLowerCase(), name);
    }
  }
  return [...found.values()];
}

/** True for a DLL that every Windows 10 and 11 PC has. */
export function isSystemDll(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith('api-ms-win-') || SYSTEM_DLLS.has(lower);
}

/** What's wrong with the DLLs an exe imports, one sentence each; empty when it starts on a clean PC. */
export function dependentProblems(dlls: readonly string[]): string[] {
  if (dlls.length === 0) return ['dumpbin listed no DLLs for it, so its output was not understood.'];
  return dlls
    .filter((dll) => !isSystemDll(dll))
    .map((dll) =>
      VISUAL_CPP_RUNTIME.test(dll)
        ? `It imports ${dll}, from the Visual C++ runtime, which a clean Windows PC doesn't have.`
        : `It imports ${dll}, which doesn't ship with Windows.`,
    );
}

/** The newest dumpbin.exe of the Visual Studio C++ tools, found with vswhere. Runs a program. */
export function findDumpbin(env: Readonly<Record<string, string | undefined>> = process.env): string {
  if (env.DUMPBIN) return env.DUMPBIN;
  const vswhere = join(
    env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
    'Microsoft Visual Studio',
    'Installer',
    'vswhere.exe',
  );
  if (!existsSync(vswhere)) throw new Error(`vswhere isn't at ${vswhere}, so dumpbin can't be found. Set DUMPBIN.`);
  const output = execFileSync(
    vswhere,
    [
      '-latest',
      '-products',
      '*',
      '-requires',
      'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
      '-find',
      'VC\\Tools\\MSVC\\**\\bin\\Hostx64\\x64\\dumpbin.exe',
    ],
    { encoding: 'utf8' },
  );
  // One line for each installed version of the tools, oldest first.
  const found = output.split(/\r?\n/).filter(Boolean).at(-1);
  if (!found) throw new Error('vswhere found no dumpbin.exe. Install the Visual Studio C++ tools, or set DUMPBIN.');
  return found;
}

/** The DLLs an exe imports, as dumpbin lists them. Runs dumpbin. */
export function dependentsOf(exe: string, dumpbin: string): string[] {
  return parseDependents(execFileSync(dumpbin, ['/nologo', '/dependents', exe], { encoding: 'utf8' }));
}

function main(): void {
  const exes = process.argv.slice(2);
  if (exes.length === 0) throw new Error('Usage: node app/scripts/release/check-dependents.ts <exe> [<exe> ...]');
  const dumpbin = findDumpbin();
  let failed = false;
  for (const exe of exes) {
    const dlls = dependentsOf(exe, dumpbin);
    const found = dependentProblems(dlls);
    found.forEach((problem) => console.error(`::error::${exe}: ${problem}`));
    if (found.length === 0) console.log(`${exe} loads only DLLs that ship with Windows: ${dlls.join(', ')}.`);
    failed ||= found.length > 0;
  }
  if (failed) process.exitCode = 1;
}

if (import.meta.main) main();
