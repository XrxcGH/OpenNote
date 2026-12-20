// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { dependentProblems, findDumpbin, isSystemDll, parseDependents } from './check-dependents.ts';

/** What dumpbin /nologo /dependents printed for the 64-bit exe of beta 13, cut short. */
const BETA_13 = [
  '',
  'Dump of file OpenNote_Windows64.exe',
  '',
  'File Type: EXECUTABLE IMAGE',
  '',
  '  Image has the following dependencies:',
  '',
  '    bcryptprimitives.dll',
  '    KERNEL32.DLL',
  '    kernel32.dll',
  '    windows.data.pdf.dll',
  '    d3d12.dll',
  '    directml.dll',
  '    api-ms-win-crt-runtime-l1-1-0.dll',
  '    MSVCP140.dll',
  '    MSVCP140_1.dll',
  '',
  '  Summary',
  '',
  '        1000 .data',
  '       69000 .pdata',
  '',
].join('\r\n');

/** A program with a delay-loaded DLL as well. */
const DELAY_LOADED = [
  'Dump of file opennote-llm.exe',
  '',
  'File Type: EXECUTABLE IMAGE',
  '',
  '  Image has the following dependencies:',
  '',
  '    KERNEL32.dll',
  '    VCRUNTIME140.dll',
  '',
  '  Image has the following delay load dependencies:',
  '',
  '    WINSPOOL.DRV',
  '    vcomp140.dll',
  '',
  '  Summary',
  '',
  '        2000 .rdata',
].join('\n');

describe('parseDependents', () => {
  it('lists each DLL once, whatever its case, and stops at the summary', () => {
    expect(parseDependents(BETA_13)).toEqual([
      'bcryptprimitives.dll',
      'KERNEL32.DLL',
      'windows.data.pdf.dll',
      'd3d12.dll',
      'directml.dll',
      'api-ms-win-crt-runtime-l1-1-0.dll',
      'MSVCP140.dll',
      'MSVCP140_1.dll',
    ]);
  });

  it('lists delay-loaded DLLs too, and the .drv printer library', () => {
    expect(parseDependents(DELAY_LOADED)).toEqual(['KERNEL32.dll', 'VCRUNTIME140.dll', 'WINSPOOL.DRV', 'vcomp140.dll']);
  });

  it('lists a library with another file extension, so the check cannot skip it', () => {
    const output = ['  Image has the following dependencies:', '', '    KERNEL32.dll', '    tool.ocx', ''].join('\n');
    expect(parseDependents(output)).toEqual(['KERNEL32.dll', 'tool.ocx']);
  });

  it('finds nothing in output that has no list, such as an error', () => {
    expect(parseDependents('')).toEqual([]);
    expect(parseDependents('LINK : fatal error LNK1181: cannot open input file "missing.exe"')).toEqual([]);
  });
});

describe('isSystemDll', () => {
  it('allows the Windows DLLs, the API sets with the Universal C runtime, and DirectML', () => {
    for (const dll of ['KERNEL32.DLL', 'ntdll.dll', 'api-ms-win-crt-heap-l1-1-0.dll', 'ucrtbase.dll', 'DirectML.dll']) {
      expect(isSystemDll(dll), dll).toBe(true);
    }
    expect(isSystemDll('dxgi.dll')).toBe(true);
    expect(isSystemDll('D3D12.dll')).toBe(true);
  });

  it('refuses the Visual C++ runtime and anything else', () => {
    for (const dll of ['MSVCP140.dll', 'msvcp140_1.dll', 'VCRUNTIME140.dll', 'VCRUNTIME140_1.dll', 'onnxruntime.dll']) {
      expect(isSystemDll(dll), dll).toBe(false);
    }
  });
});

describe('dependentProblems', () => {
  it('names the Visual C++ runtime DLLs of beta 13, and only those', () => {
    expect(dependentProblems(parseDependents(BETA_13))).toEqual([
      "It imports MSVCP140.dll, from the Visual C++ runtime, which a clean Windows PC doesn't have.",
      "It imports MSVCP140_1.dll, from the Visual C++ runtime, which a clean Windows PC doesn't have.",
    ]);
  });

  it('counts a delay-loaded runtime, and names a DLL from elsewhere', () => {
    expect(dependentProblems(['KERNEL32.dll', 'vcomp140.dll', 'WebView2Loader.dll'])).toEqual([
      "It imports vcomp140.dll, from the Visual C++ runtime, which a clean Windows PC doesn't have.",
      "It imports WebView2Loader.dll, which doesn't ship with Windows.",
    ]);
  });

  it('passes a program that loads only Windows DLLs', () => {
    expect(dependentProblems(['KERNEL32.dll', 'api-ms-win-crt-runtime-l1-1-0.dll', 'WINSPOOL.DRV'])).toEqual([]);
  });

  it('fails when dumpbin listed nothing, so a changed output format cannot pass the check', () => {
    expect(dependentProblems([])).toEqual(['dumpbin listed no DLLs for it, so its output was not understood.']);
  });
});

describe('findDumpbin', () => {
  it('uses DUMPBIN when it is set', () => {
    expect(findDumpbin({ DUMPBIN: 'C:\\tools\\dumpbin.exe' })).toBe('C:\\tools\\dumpbin.exe');
  });

  it('says how to fix a machine without vswhere', () => {
    expect(() => findDumpbin({ 'ProgramFiles(x86)': 'Z:\\nowhere' })).toThrow(/Set DUMPBIN/);
  });
});
