/**
 * [INPUT]: 依赖 node:child_process，调用操作系统原生图形文件/目录选择对话框（macOS Finder osascript / Windows Forms / Linux zenity）
 * [OUTPUT]: 对外提供 pickNativeDirectory 与 pickNativeFile，返回用户点选的绝对路径或 canceled 状态
 * [POS]: src/server 的原生系统文件对话框适配器，供 wsBridge.ts 响应前端工作区“打开文件夹/打开文件”请求
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { execFile } from 'node:child_process';

export interface NativePickResult {
  ok: boolean;
  canceled?: boolean;
  path?: string;
  error?: string;
}

function runExecFile(
  cmd: string,
  args: string[],
  timeoutMs = 120_000
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      const exitCode =
        err && typeof (err as { code?: unknown }).code === 'number'
          ? ((err as { code: number }).code)
          : err
            ? 1
            : 0;
      resolve({
        code: exitCode,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? (err ? err.message : '')),
      });
    });
  });
}

export async function pickNativeDirectory(defaultDir?: string): Promise<NativePickResult> {
  if (process.platform === 'darwin') {
    const defaultLocClause =
      defaultDir && !defaultDir.includes('"')
        ? ` default location (POSIX file "${defaultDir}")`
        : '';
    const script = [
      'try',
      '  set frontApp to path to frontmost application as text',
      '  tell application frontApp',
      `    set chosenFolder to choose folder with prompt "选择要加入 JMark 工作区的文件夹："${defaultLocClause}`,
      '  end tell',
      '  return POSIX path of chosenFolder',
      'on error errMsg number errNum',
      '  if errNum is -128 then return "__CANCELED__"',
      '  set chosenFallback to choose folder with prompt "选择要加入 JMark 工作区的文件夹："',
      '  return POSIX path of chosenFallback',
      'end try',
    ].join('\n');

    const res = await runExecFile('osascript', ['-e', script]);
    const out = res.stdout.trim();
    if (out === '__CANCELED__' || /User canceled|-128/i.test(res.stderr)) {
      return { ok: true, canceled: true };
    }
    if (res.code === 0 && out) {
      return { ok: true, path: out.replace(/\/+$/, '') || '/' };
    }
    return { ok: false, error: res.stderr.trim() || '未能调起访达文件夹选择窗口' };
  }

  if (process.platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms;',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog;',
      '$dlg.Description = "选择要加入 JMark 工作区的文件夹";',
      'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath } else { Write-Output "__CANCELED__" }',
    ].join(' ');
    const res = await runExecFile('powershell.exe', ['-NoProfile', '-STA', '-Command', ps]);
    const out = res.stdout.trim();
    if (!out || out === '__CANCELED__') return { ok: true, canceled: true };
    return { ok: true, path: out };
  }

  const res = await runExecFile('zenity', ['--file-selection', '--directory', '--title=选择项目文件夹']);
  if (res.code !== 0 || !res.stdout.trim()) {
    return { ok: true, canceled: true };
  }
  return { ok: true, path: res.stdout.trim() };
}

export async function pickNativeFile(defaultDir?: string): Promise<NativePickResult> {
  if (process.platform === 'darwin') {
    const defaultLocClause =
      defaultDir && !defaultDir.includes('"')
        ? ` default location (POSIX file "${defaultDir}")`
        : '';
    // Note: Do NOT pass strict UTI `of type` on macOS Monterey 12.x, where `.md` files often have
    // dynamic UTIs and would be grayed out in Finder. Path extension validation runs immediately after selection.
    const script = [
      'try',
      '  set frontApp to path to frontmost application as text',
      '  tell application frontApp',
      `    set chosenFile to choose file with prompt "选择要在 JMark 打开的文稿（.txt / .md）或图片："${defaultLocClause}`,
      '  end tell',
      '  return POSIX path of chosenFile',
      'on error errMsg number errNum',
      '  if errNum is -128 then return "__CANCELED__"',
      '  set chosenFallback to choose file with prompt "选择要在 JMark 打开的文稿（.txt / .md）或图片："',
      '  return POSIX path of chosenFallback',
      'end try',
    ].join('\n');

    const res = await runExecFile('osascript', ['-e', script]);
    const out = res.stdout.trim();
    if (out === '__CANCELED__' || /User canceled|-128/i.test(res.stderr)) {
      return { ok: true, canceled: true };
    }
    if (res.code === 0 && out) {
      return { ok: true, path: out };
    }
    return { ok: false, error: res.stderr.trim() || '未能调起访达文件选择窗口' };
  }

  if (process.platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms;',
      '$dlg = New-Object System.Windows.Forms.OpenFileDialog;',
      '$dlg.Filter = "JMark 支持文档 (*.txt;*.md;*.markdown;*.png;*.jpg;*.webp;*.svg)|*.txt;*.md;*.markdown;*.mdx;*.png;*.jpg;*.jpeg;*.webp;*.svg;*.gif|所有文件 (*.*)|*.*";',
      'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.FileName } else { Write-Output "__CANCELED__" }',
    ].join(' ');
    const res = await runExecFile('powershell.exe', ['-NoProfile', '-STA', '-Command', ps]);
    const out = res.stdout.trim();
    if (!out || out === '__CANCELED__') return { ok: true, canceled: true };
    return { ok: true, path: out };
  }

  const res = await runExecFile('zenity', ['--file-selection', '--title=选择要在 JMark 打开的文件']);
  if (res.code !== 0 || !res.stdout.trim()) {
    return { ok: true, canceled: true };
  }
  return { ok: true, path: res.stdout.trim() };
}
