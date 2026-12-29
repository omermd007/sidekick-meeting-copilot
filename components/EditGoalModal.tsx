'use client';
// Focus & memory editor for a live meeting (⋯ → Focus & memory, or the Focus chip).
// The parent mounts it only while open, so each open starts from the current values
// (no "reset state in an effect"). Built on the native <dialog> Modal.
import type { ChangeEvent } from 'react';
import { useRef, useState } from 'react';
import { Brain, Check, RotateCcw, Target, Upload, Zap } from 'lucide-react';
import { Modal } from './ui/Modal';

interface EditGoalModalProps {
  initialGoal: string;
  initialMemory: string;
  onClose: () => void;
  onSave: (goal: string, memory: string, answerNow: boolean) => void;
  /** A card is drafting: "Save & answer now" waits. */
  busy?: boolean;
}

const PRESET_TEMPLATES: { label: string; text: string }[] = [
  {
    label: 'Discovery',
    text: 'Help me uncover gaps and unstated needs, and suggest sharp discovery questions about goals, constraints, timelines, and who decides.',
  },
  {
    label: 'Risk & compliance',
    text: 'Focus on risks, dependencies, approvals, security or compliance gaps, and anything the room is assuming without checking.',
  },
  {
    label: 'Scope, budget & timeline',
    text: 'Keep us anchored to the agreed scope, budget, and dates; flag scope creep and commitments made without the dependencies being ready.',
  },
  {
    label: 'Executive & business value',
    text: 'Focus on business ROI, executive talking points, strategic milestone planning, and enterprise change management.',
  },
  {
    label: 'Objection handling',
    text: 'Help me address hesitations and objections, compare our approach fairly against alternatives, and give confident, honest answers.',
  },
];

export function EditGoalModal({ initialGoal, initialMemory, onClose, onSave, busy = false }: EditGoalModalProps) {
  const [tab, setTab] = useState<'goal' | 'memory'>('goal');
  const [goal, setGoal] = useState(initialGoal);
  const [memory, setMemory] = useState(initialMemory);
  const fileRef = useRef<HTMLInputElement>(null);

  const save = (answerNow: boolean) => {
    if (!goal.trim()) return;
    onSave(goal.trim(), memory.trim(), answerNow);
    onClose();
  };

  const importFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    void file.text().then((text) => {
      if (!text) return;
      setMemory(text);
      setTab('memory');
    });
  };

  const tabClass = (active: boolean) =>
    `inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
      active ? 'bg-accent/15 text-fg' : 'text-muted hover:bg-surface-2 hover:text-fg'
    }`;

  return (
    <Modal
      size="lg"
      icon={<Target className="h-5 w-5" />}
      title="Focus & memory"
      description="Changes apply to the next card and chat answer. The transcript is kept."
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn-quiet mr-auto" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn-ghost" onClick={() => save(false)} disabled={!goal.trim()}>
            <Check className="h-4 w-4" aria-hidden /> Save
          </button>
          <button type="button" className="btn-primary" onClick={() => save(true)} disabled={!goal.trim() || busy}>
            <Zap className="h-4 w-4" aria-hidden /> Save &amp; answer now
          </button>
        </>
      }
    >
      <div className="mb-4 flex gap-1" role="tablist" aria-label="Edit">
        <button type="button" role="tab" aria-selected={tab === 'goal'} className={tabClass(tab === 'goal')} onClick={() => setTab('goal')}>
          <Target className="h-4 w-4" aria-hidden /> Meeting focus
        </button>
        <button type="button" role="tab" aria-selected={tab === 'memory'} className={tabClass(tab === 'memory')} onClick={() => setTab('memory')}>
          <Brain className="h-4 w-4" aria-hidden /> Project memory
        </button>
      </div>

      {tab === 'goal' ? (
        <div className="space-y-4">
          <div>
            <p className="label">Quick presets</p>
            <div className="flex flex-wrap gap-1.5">
              {PRESET_TEMPLATES.map((p) => (
                <button key={p.label} type="button" onClick={() => setGoal(p.text)} className="chip py-1 transition-colors hover:border-accent/50 hover:text-fg">
                  {p.label}
                </button>
              ))}
            </div>
          </div>
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label htmlFor="edit-goal" className="label mb-0">
                What should Sidekick help you with?
              </label>
              <button type="button" className="btn-quiet h-7 px-2 text-xs" onClick={() => setGoal(initialGoal)}>
                <RotateCcw className="h-3 w-3" aria-hidden /> Reset
              </button>
            </div>
            <textarea id="edit-goal" value={goal} onChange={(e) => setGoal(e.target.value)} rows={6} className="field resize-y leading-relaxed" />
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3">
            <label htmlFor="edit-memory" className="label mb-0">
              Background, scope, stakeholders, constraints: the ground truth Sidekick cross-checks.
            </label>
            <input ref={fileRef} type="file" accept=".md,.txt,.markdown" className="hidden" onChange={importFile} />
            <button type="button" className="btn-ghost h-8 shrink-0" onClick={() => fileRef.current?.click()}>
              <Upload className="h-3.5 w-3.5" aria-hidden /> Import .md
            </button>
          </div>
          <textarea
            id="edit-memory"
            value={memory}
            onChange={(e) => setMemory(e.target.value)}
            rows={12}
            className="field resize-y font-mono text-xs leading-relaxed"
            placeholder="# Project overview"
          />
        </div>
      )}
    </Modal>
  );
}
