// Server-side runner for Sidekick's compiled macOS Swift helpers (native/bin/*).
// Security: executes ONLY hardcoded allow-listed binaries strictly inside native/bin/
// via execFile/spawn (zero shell interpolation) with allow-listed subcommands.
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { NativePermissions } from '../../types.ts';

const execFileAsync = promisify(execFile);

const ALLOWED_BINARIES = new Set(['sidekick-audio', 'sidekick-mac'] as const);
type HelperName = 'sidekick-audio' | 'sidekick-mac';

export const CALL_APP_BUNDLE_IDS = [
  'com.google.Chrome',
  'company.thebrowser.Browser',
  'com.brave.Browser',
  'com.microsoft.edgemac',
  'com.apple.Safari',
  'us.zoom.xos',
  'com.microsoft.teams2',
  'com.microsoft.teams',
  'Cisco-Systems.Spark',
  'com.cisco.webexmeetingsapp',
] as const;

export function nativeBinDir(): string {
  return path.resolve(process.cwd(), 'native', 'bin');
}

export function resolveHelperBinary(name: HelperName): string | null {
  if (!ALLOWED_BINARIES.has(name)) return null;
  const binDir = nativeBinDir();
  const full = path.resolve(binDir, name);
  if (!full.startsWith(binDir + path.sep)) return null;
  try {
    fs.accessSync(full, fs.constants.X_OK);
    return full;
  } catch {
    return null;
  }
}

export function areNativeHelpersBuilt(): boolean {
  return process.platform === 'darwin' && Boolean(resolveHelperBinary('sidekick-audio')) && Boolean(resolveHelperBinary('sidekick-mac'));
}

let cachedBlockedMtime: number | null = null;

export async function getNativePermissions(): Promise<NativePermissions> {
  if (process.platform !== 'darwin') {
    return { platform: process.platform, helpersBuilt: false, mic: 'unsupported', systemAudio: -1, accessibility: false };
  }
  const macBin = resolveHelperBinary('sidekick-mac');
  const audioBin = resolveHelperBinary('sidekick-audio');
  if (!macBin || !audioBin) {
    cachedBlockedMtime = null;
    return { platform: 'darwin', helpersBuilt: false, mic: 'notDetermined', systemAudio: 2, accessibility: false };
  }
  // Avoid re-triggering repeated endpoint-security popups on every page reload
  // while the binary on disk has not changed.
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(macBin).mtimeMs;
    if (cachedBlockedMtime !== null && cachedBlockedMtime === mtimeMs) {
      return {
        platform: 'darwin',
        helpersBuilt: true,
        blockedByPolicy: true,
        mic: 'notDetermined',
        systemAudio: 2,
        accessibility: false,
      };
    }
  } catch {
    /* ignore */
  }
  try {
    const { stdout } = await execFileAsync(macBin, ['permissions'], { timeout: 5_000, maxBuffer: 64 * 1024 });
    cachedBlockedMtime = null;
    const parsed = JSON.parse(stdout) as { mic?: string; systemAudio?: number; accessibility?: boolean };
    const mic =
      parsed.mic === 'authorized' || parsed.mic === 'denied' || parsed.mic === 'restricted' || parsed.mic === 'notDetermined'
        ? parsed.mic
        : 'notDetermined';
    return {
      platform: 'darwin',
      helpersBuilt: true,
      blockedByPolicy: false,
      mic,
      systemAudio: typeof parsed.systemAudio === 'number' ? parsed.systemAudio : 2,
      accessibility: Boolean(parsed.accessibility),
    };
  } catch (err) {
    const e = err as { code?: string | number; signal?: string; stderr?: string; message?: string };
    const blocked =
      e.signal === 'SIGKILL' ||
      e.code === 137 ||
      e.code === 'EACCES' ||
      e.code === 'EPERM' ||
      /blocked|not allowed|operation not permitted/i.test(`${e.stderr ?? ''} ${e.message ?? ''}`);
    if (blocked && mtimeMs) cachedBlockedMtime = mtimeMs;
    return {
      platform: 'darwin',
      helpersBuilt: true,
      blockedByPolicy: blocked,
      mic: 'notDetermined',
      systemAudio: 2,
      accessibility: false,
    };
  }
}

export async function requestNativePermission(kind: 'mic' | 'systemAudio' | 'accessibility'): Promise<NativePermissions> {
  const macBin = resolveHelperBinary('sidekick-mac');
  if (!macBin) return getNativePermissions();
  const cmd = kind === 'mic' ? 'mic-auth' : kind === 'systemAudio' ? 'audio-auth' : 'ax-auth';
  try {
    await execFileAsync(macBin, [cmd], { timeout: 120_000, maxBuffer: 64 * 1024 });
  } catch {
    /* permission prompt cancelled or timed out */
  }
  return getNativePermissions();
}

export function spawnNativeAudio(): ChildProcessWithoutNullStreams | null {
  const bin = resolveHelperBinary('sidekick-audio');
  if (!bin) return null;
  return spawn(bin, ['record'], { stdio: ['pipe', 'pipe', 'pipe'] });
}

export function spawnCallWatch(intervalMs = 700): ChildProcessWithoutNullStreams | null {
  const bin = resolveHelperBinary('sidekick-mac');
  if (!bin) return null;
  const ms = String(Math.max(300, Math.min(3000, Math.round(intervalMs))));
  return spawn(bin, ['call-watch', ms, ...CALL_APP_BUNDLE_IDS], { stdio: ['pipe', 'pipe', 'pipe'] });
}
