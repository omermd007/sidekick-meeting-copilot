'use client';
// macOS Native Helpers settings: status + permission requests for the optional local Swift
// helpers (Core Audio system-audio tap + automatic speaker names). Falls back to Chrome Tab Share.
import { useState } from 'react';
import { Eye, Laptop, Mic, ShieldAlert, ShieldCheck, Volume2 } from 'lucide-react';
import type { NativePermissions } from '../types';
import { Modal } from './ui/Modal';
import { toast } from './ui/Toaster';

interface MacHelpersModalProps {
  nativePerms: NativePermissions;
  onClose: () => void;
  onNativeUpdated: (perms: NativePermissions) => void;
}

export function MacHelpersModal({ nativePerms, onClose, onNativeUpdated }: MacHelpersModalProps) {
  const [authBusy, setAuthBusy] = useState<string | null>(null);

  const requestPerm = async (kind: 'mic' | 'systemAudio' | 'accessibility') => {
    setAuthBusy(kind);
    try {
      const res = await fetch('/api/native/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind }),
      });
      const perms = (await res.json()) as NativePermissions;
      if (res.ok) onNativeUpdated(perms);
    } catch {
      toast('Could not request permission.', 'error');
    } finally {
      setAuthBusy(null);
    }
  };

  return (
    <Modal
      size="lg"
      icon={<Laptop className="h-5 w-5" />}
      title="Mac Helpers"
      description="Optional native helpers capture system audio without a tab picker and name Meet/Zoom speakers automatically."
      onClose={onClose}
      footer={
        <button type="button" className="btn-quiet" onClick={onClose}>
          Close
        </button>
      }
    >
      <div className="space-y-5 text-sm">
        <section className="space-y-2.5 rounded-xl border border-line bg-canvas/60 p-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-semibold text-fg">macOS Native Helpers (Core Audio + Auto Speaker Names)</h3>
            {nativePerms.blockedByPolicy ? (
              <span className="chip border-warn/50 text-warn">
                <ShieldAlert className="h-3 w-3" aria-hidden /> Blocked by endpoint policy
              </span>
            ) : nativePerms.helpersBuilt ? (
              <span className="chip border-live/50 text-live">
                <ShieldCheck className="h-3 w-3" aria-hidden /> Compiled
              </span>
            ) : (
              <span className="chip">Not built (`npm run build:native`)</span>
            )}
          </div>

          {nativePerms.blockedByPolicy ? (
            <p className="text-xs leading-relaxed text-muted">
              This Mac&rsquo;s endpoint security allow-list blocked executing the unsigned local Swift helpers (`native/bin/sidekick-audio`,
              `native/bin/sidekick-mac`). Sidekick automatically uses <strong>Chrome Tab Share</strong> instead — zero setup broken. If you later
              code-sign or allowlist those binaries, zero-picker system audio and automatic Meet/Zoom speaker naming unlock automatically.
            </p>
          ) : nativePerms.helpersBuilt ? (
            <div className="grid gap-2 sm:grid-cols-3">
              <div className="flex items-center justify-between rounded-lg border border-line bg-surface px-3 py-2 text-xs">
                <span className="flex items-center gap-1.5">
                  <Mic className="h-3.5 w-3.5 text-muted" aria-hidden /> Mic
                </span>
                {nativePerms.mic === 'authorized' ? (
                  <span className="font-medium text-live">Allowed</span>
                ) : (
                  <button
                    type="button"
                    className="btn-quiet h-6 px-2 text-xs text-accent"
                    disabled={authBusy !== null}
                    onClick={() => void requestPerm('mic')}
                  >
                    {authBusy === 'mic' ? '…' : 'Allow'}
                  </button>
                )}
              </div>
              <div className="flex items-center justify-between rounded-lg border border-line bg-surface px-3 py-2 text-xs">
                <span className="flex items-center gap-1.5">
                  <Volume2 className="h-3.5 w-3.5 text-muted" aria-hidden /> System Audio
                </span>
                {nativePerms.systemAudio === 0 ? (
                  <span className="font-medium text-live">Allowed</span>
                ) : (
                  <button
                    type="button"
                    className="btn-quiet h-6 px-2 text-xs text-accent"
                    disabled={authBusy !== null}
                    onClick={() => void requestPerm('systemAudio')}
                  >
                    {authBusy === 'systemAudio' ? '…' : 'Allow'}
                  </button>
                )}
              </div>
              <div className="flex items-center justify-between rounded-lg border border-line bg-surface px-3 py-2 text-xs">
                <span className="flex items-center gap-1.5">
                  <Eye className="h-3.5 w-3.5 text-muted" aria-hidden /> Speaker Names
                </span>
                {nativePerms.accessibility ? (
                  <span className="font-medium text-live">Allowed</span>
                ) : (
                  <button
                    type="button"
                    className="btn-quiet h-6 px-2 text-xs text-accent"
                    disabled={authBusy !== null}
                    onClick={() => void requestPerm('accessibility')}
                  >
                    {authBusy === 'accessibility' ? '…' : 'Allow'}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <p className="text-xs leading-relaxed text-muted">
              Run <code className="text-fg">npm run build:native</code> (requires Xcode command-line tools), restart Sidekick, then
              reopen this dialog to grant permissions. Until then Sidekick uses <strong>Chrome Tab Share</strong>.
            </p>
          )}
        </section>
      </div>
    </Modal>
  );
}
