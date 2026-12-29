'use client';
// Native <dialog> + showModal(): focus trap, Esc and an inert background for free.
// Parents mount <Modal> only while it's open, so every open starts with fresh state
// (no "reset state in an effect" dance).
import type { ReactNode } from 'react';
import { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';

const WIDTHS = { sm: 'max-w-md', md: 'max-w-xl', lg: 'max-w-2xl' } as const;

interface ModalProps {
  title: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  onClose: () => void;
  children?: ReactNode;
  footer?: ReactNode;
  size?: keyof typeof WIDTHS;
  /** false while work is in flight: Esc, backdrop and × are ignored. */
  dismissible?: boolean;
}

export function Modal({ title, description, icon, onClose, children, footer, size = 'md', dismissible = true }: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      onCancel={(e) => {
        e.preventDefault(); // React state stays the source of truth
        if (dismissible) onClose();
      }}
      onClick={(e) => {
        if (dismissible && e.target === e.currentTarget) onClose(); // backdrop
      }}
      className={`w-[calc(100%-2rem)] ${WIDTHS[size]} overflow-hidden rounded-2xl border border-line bg-surface p-0 text-fg shadow-2xl`}
    >
      <div className="flex max-h-[85vh] flex-col">
        <div className="flex items-start gap-3 border-b border-line px-6 py-4">
          {icon && <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent">{icon}</div>}
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-lg font-semibold">
              {title}
            </h2>
            {description && (
              <p id={descriptionId} className="mt-0.5 text-sm text-muted">
                {description}
              </p>
            )}
          </div>
          <button type="button" className="icon-action -mr-2" onClick={onClose} disabled={!dismissible} aria-label="Close">
            <X className="h-5 w-5" />
          </button>
        </div>
        {children && <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-6 py-4">{children}</div>}
        {footer && <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line px-6 py-3">{footer}</div>}
      </div>
    </dialog>
  );
}
