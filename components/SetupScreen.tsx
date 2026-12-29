'use client';
// Setup: project profile, meeting focus, memory, names & terms, documents → Start.
// The tab picker opens straight from the Start click (getDisplayMedia needs the user
// gesture), before /api/setup runs. Mounted client-only, so profiles load from
// localStorage in the state initializer (keys unchanged from v3).
import type { ClipboardEvent, DragEvent, FormEvent, ReactNode } from 'react';
import { useRef, useState } from 'react';
import { Brain, ChevronDown, CloudUpload, FileText, FolderKanban, LoaderCircle, Mic, Play, Save, Target, Upload, UserRound, WandSparkles, X } from 'lucide-react';
import type { MeetingTabResult } from '../lib/audio/capture';
import { requestMeetingTab } from '../lib/audio/capture';
import { IDENTITY_CAPS, loadIdentity, saveIdentity } from '../lib/identity';
import { mergeKeyterms, parseKeytermInput, suggestKeyterms } from '../lib/keyterms';
import { loadModel, loadProfiles, NEW_PROFILE_ID, saveModel, saveProfiles } from '../lib/profiles';
import type { AudioCaptureMode, MeetingAttendee, ProjectProfile } from '../types';
import { AVAILABLE_MODELS } from '../types';
import { GeminiSparkle } from './ui/GoogleIcons';
import { toast } from './ui/Toaster';
import { Logo, ThemeSwitch } from './ui/ThemeSwitch';

export interface SetupForm {
  meetingId?: string;
  meetingTitle?: string;
  attendees?: MeetingAttendee[];
  /** Optional: how Sidekick refers to you in prompts (saved in this browser). */
  userName?: string;
  /** Optional: your role / what you do (saved in this browser). */
  userRole?: string;
  projectName: string;
  projectSlug?: string;
  hotContextFile?: string;
  projectGoal: string;
  projectMemory: string;
  keyterms: string[];
  files: File[];
  model: string;
  /** "In the room? Start with mic only": no tab picker (vs. a cancelled picker). */
  micOnly: boolean;
  /** Mac native Core Audio process tap vs Chrome tab share. */
  audioMode?: AudioCaptureMode;
}

interface SetupScreenProps {
  recovery?: ReactNode;
  starting: boolean;
  /** Set by the page when /api/setup or the start itself failed. */
  error: string | null;
  /** Embedded inside MeetingsHub (omits outer header/page chrome). */
  embedded?: boolean;
  audioMode?: AudioCaptureMode;
  onStart: (form: SetupForm, meetingTab: Promise<MeetingTabResult>) => void;
  onRehearse: () => void;
}

const ACCEPT = '.pdf,.png,.jpg,.jpeg,.webp,.txt,.md,.csv,.json';
const MB = 1024 * 1024;

function initialState() {
  const profiles = loadProfiles();
  const first = profiles[0];
  const identity = loadIdentity();
  return {
    userName: identity.name ?? '',
    userRole: identity.role ?? '',
    profiles,
    profileId: first.id,
    name: first.name,
    goal: first.projectGoal,
    memory: first.projectMemory,
    terms: (first.keyterms ?? []).join(', '),
    model: loadModel(),
  };
}

function sizeLabel(bytes: number): string {
  return bytes >= MB ? `${(bytes / MB).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function SetupScreen({ recovery, starting, error, embedded = false, audioMode = 'browser', onStart, onRehearse }: SetupScreenProps) {
  const [init] = useState(initialState);
  const [userName, setUserName] = useState(init.userName);
  const [userRole, setUserRole] = useState(init.userRole);
  const [profiles, setProfiles] = useState<ProjectProfile[]>(init.profiles);
  const [profileId, setProfileId] = useState(init.profileId);
  const [name, setName] = useState(init.name);
  const [goal, setGoal] = useState(init.goal);
  const [memory, setMemory] = useState(init.memory);
  const [terms, setTerms] = useState(init.terms);
  const [model, setModel] = useState(init.model);
  const [files, setFiles] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [showMemory, setShowMemory] = useState(false);
  const goalRef = useRef<HTMLTextAreaElement>(null);
  const memoryFileRef = useRef<HTMLInputElement>(null);
  const docsRef = useRef<HTMLInputElement>(null);

  const termList = parseKeytermInput(terms);
  const totalBytes = files.reduce((n, f) => n + f.size, 0);
  const shownError = localError ?? error;

  const selectProfile = (id: string) => {
    setProfileId(id);
    setLocalError(null);
    if (id === NEW_PROFILE_ID) {
      setName('New project');
      setGoal('');
      setMemory('');
      setTerms('');
      return;
    }
    const p = profiles.find((x) => x.id === id);
    if (!p) return;
    setName(p.name);
    setGoal(p.projectGoal);
    setMemory(p.projectMemory);
    setTerms((p.keyterms ?? []).join(', '));
  };

  const saveProfile = (silent: boolean) => {
    const trimmed = name.trim();
    if (!trimmed) {
      if (!silent) toast('Give the project a name first.', 'error');
      return;
    }
    const id = profileId === NEW_PROFILE_ID ? `custom-${Date.now()}` : profileId;
    const profile: ProjectProfile = {
      id,
      name: trimmed,
      projectGoal: goal.trim(),
      projectMemory: memory.trim(),
      keyterms: parseKeytermInput(terms),
      updatedAt: new Date().toISOString(),
    };
    const next = [profile, ...profiles.filter((p) => p.id !== id)];
    setProfiles(next);
    setProfileId(id);
    const ok = saveProfiles(next);
    if (!silent) toast(ok ? `Saved “${trimmed}”.` : 'Couldn’t save: browser storage is blocked.', ok ? 'success' : 'error');
  };

  const persistIdentity = (nextName: string, nextRole: string) => {
    saveIdentity({ name: nextName, role: nextRole });
  };

  const chooseModel = (id: string) => {
    setModel(id);
    saveModel(id);
  };

  const importMemory = (file: File | undefined) => {
    if (!file) return;
    void file.text().then((text) => {
      if (!text) return;
      setMemory(text);
      if (!name.trim() || name === 'New project') setName(file.name.replace(/\.[^/.]+$/, ''));
      toast(`Imported “${file.name}” into project memory.`);
    });
  };

  const suggestTerms = () => {
    const merged = mergeKeyterms(termList, suggestKeyterms(`${memory}\n${goal}`));
    const added = merged.length - termList.length;
    if (added <= 0) {
      toast('No new names or terms found in your memory and focus.', 'info');
      return;
    }
    setTerms(merged.join(', '));
    toast(`Added ${added} term${added === 1 ? '' : 's'} from your memory.`);
  };

  const addFiles = (list: FileList | File[] | null) => {
    if (!list?.length) return;
    const incoming = Array.from(list);
    setFiles((prev) => {
      const seen = new Set(prev.map((f) => `${f.name}:${f.size}`));
      return [...prev, ...incoming.filter((f) => !seen.has(`${f.name}:${f.size}`))];
    });
  };

  const onPaste = (e: ClipboardEvent) => {
    const pastedFiles = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith('image/') || f.type === 'application/pdf');
    if (!pastedFiles.length) return;
    e.preventDefault();
    const stamped = pastedFiles.map((f, i) => {
      if (f.name && f.name !== 'image.png' && f.name !== 'blob') return f;
      const ext = f.type === 'image/jpeg' ? '.jpg' : f.type === 'image/webp' ? '.webp' : '.png';
      return new File([f], `diagram-${Date.now()}${i ? `-${i + 1}` : ''}${ext}`, { type: f.type });
    });
    addFiles(stamped);
    toast(`Attached ${stamped.length === 1 ? `“${stamped[0].name}”` : `${stamped.length} diagrams`} from clipboard.`);
  };

  const start = (shareTab: boolean) => {
    if (starting) return;
    if (!goal.trim()) {
      setLocalError('Add a meeting focus: it tells Sidekick what to help you with.');
      goalRef.current?.focus();
      return;
    }
    setLocalError(null);
    // First, while the click still counts as a user gesture: Chrome's tab picker (skipped in Mac native mode).
    const useNative = shareTab && audioMode === 'native';
    const tab =
      shareTab && !useNative
        ? requestMeetingTab()
        : Promise.resolve<MeetingTabResult>({ stream: null, error: null });
    saveProfile(true);
    persistIdentity(userName, userRole);
    onStart(
      {
        userName: userName.trim() || undefined,
        userRole: userRole.trim() || undefined,
        projectName: name.trim() || 'Meeting',
        projectGoal: goal.trim(),
        projectMemory: memory.trim(),
        keyterms: termList,
        files,
        model,
        micOnly: !shareTab,
        audioMode: useNative ? 'native' : 'browser',
      },
      tab,
    );
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    start(true);
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    addFiles(e.dataTransfer.files);
  };

  const formNode = (
        <form
          onSubmit={onSubmit}
          onPaste={onPaste}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            if (e.metaKey || e.ctrlKey) {
              e.preventDefault();
              start(true);
            } else if ((e.target as HTMLElement).tagName === 'INPUT') {
              e.preventDefault(); // no surprise tab picker from Enter in a text field
            }
          }}
          className="panel space-y-5 p-5 shadow-xl shadow-black/10 sm:p-6"
        >
          <div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="user-name" className="label flex items-center gap-1.5">
                  <UserRound className="h-3.5 w-3.5" aria-hidden /> Your name <span className="font-normal text-muted">(optional)</span>
                </label>
                <input
                  id="user-name"
                  value={userName}
                  maxLength={IDENTITY_CAPS.name}
                  autoComplete="name"
                  onChange={(e) => {
                    setUserName(e.target.value);
                    persistIdentity(e.target.value, userRole);
                  }}
                  className="field"
                  placeholder="e.g. Alex Rivera"
                />
              </div>
              <div>
                <label htmlFor="user-role" className="label">
                  Your role / what you do <span className="font-normal text-muted">(optional)</span>
                </label>
                <input
                  id="user-role"
                  value={userRole}
                  maxLength={IDENTITY_CAPS.role}
                  autoComplete="organization-title"
                  onChange={(e) => {
                    setUserRole(e.target.value);
                    persistIdentity(userName, e.target.value);
                  }}
                  className="field"
                  placeholder="e.g. Account executive at a SaaS company"
                />
              </div>
            </div>
            <p className="mt-1.5 text-xs text-muted">
              Lets Sidekick write lines in your voice and notice when someone asks you by name. Saved only in this browser.
            </p>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="profile" className="label flex items-center gap-1.5">
                <FolderKanban className="h-3.5 w-3.5" aria-hidden /> Project
              </label>
              <select id="profile" value={profileId} onChange={(e) => selectProfile(e.target.value)} className="field">
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
                <option value={NEW_PROFILE_ID}>+ New project…</option>
              </select>
            </div>
            <div>
              <label htmlFor="model" className="label flex items-center justify-between gap-1.5">
                <span className="flex items-center gap-1.5">
                  <GeminiSparkle colored className="h-3.5 w-3.5" /> Model
                </span>
                <span className="text-[11px] font-normal text-muted">
                  Gemini API · OpenRouter
                </span>
              </label>
              <select id="model" value={model} onChange={(e) => chooseModel(e.target.value)} className="field">
                <optgroup label="Google — Gemini API">
                  {AVAILABLE_MODELS.filter((m) => m.billing === 'gemini').map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}{m.tag ? ` · ${m.tag}` : ''}
                    </option>
                  ))}
                </optgroup>
                <optgroup label="OpenRouter">
                  {AVAILABLE_MODELS.filter((m) => m.billing === 'openrouter').map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}{m.tag ? ` · ${m.tag}` : ''}
                    </option>
                  ))}
                </optgroup>
              </select>
            </div>
          </div>

          <div>
            <label htmlFor="project-name" className="label">
              Project name
            </label>
            <div className="flex gap-2">
              <input id="project-name" value={name} onChange={(e) => setName(e.target.value)} className="field" placeholder="e.g. Q3 renewal with Acme" />
              <button type="button" className="btn-ghost shrink-0" onClick={() => saveProfile(false)} title="Save this project for next time">
                <Save className="h-4 w-4" aria-hidden /> Save
              </button>
            </div>
          </div>

          <div>
            <label htmlFor="goal" className="label flex items-center gap-1.5">
              <Target className="h-3.5 w-3.5" aria-hidden /> Meeting focus <span className="text-danger">*</span>
            </label>
            <textarea
              id="goal"
              ref={goalRef}
              value={goal}
              onChange={(e) => {
                setGoal(e.target.value);
                if (localError) setLocalError(null);
              }}
              rows={3}
              required
              aria-invalid={Boolean(localError)}
              className="field resize-y leading-relaxed"
              placeholder="e.g. Help me lead this client call: answer questions confidently, spot risks and gaps, and suggest good discovery questions."
            />
          </div>

          <div className="rounded-xl border border-line bg-surface/40 p-3.5 transition-colors">
            <button
              type="button"
              onClick={() => setShowMemory((s) => !s)}
              className="group flex w-full items-center justify-between text-left focus-visible:outline-none"
              aria-expanded={showMemory}
              aria-controls="memory-panel"
            >
              <div className="flex items-center gap-2">
                <Brain className="h-4 w-4 text-muted group-hover:text-fg transition-colors" aria-hidden />
                <span className="text-sm font-medium text-fg">Project memory &amp; background</span>
                {memory.trim() ? (
                  <span className="chip py-0.5 text-[11px] text-muted font-normal">
                    Configured ({memory.trim().length.toLocaleString()} chars)
                  </span>
                ) : (
                  <span className="text-xs text-muted">(Optional)</span>
                )}
              </div>
              <div className="flex items-center gap-1.5 text-xs text-muted group-hover:text-fg transition-colors">
                <span>{showMemory ? 'Hide' : 'Expand / Edit'}</span>
                <ChevronDown className={`h-4 w-4 transition-transform duration-200 ${showMemory ? 'rotate-180' : ''}`} aria-hidden />
              </div>
            </button>

            {showMemory && (
              <div id="memory-panel" className="mt-3.5 space-y-2 border-t border-line/70 pt-3.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs text-muted">
                    Persistent background, stakeholders, offerings, rules, and constraints. Ground truth for all cards and chat.
                  </p>
                  <div className="flex items-center gap-2">
                    <input
                      ref={memoryFileRef}
                      type="file"
                      accept=".md,.txt,.markdown"
                      className="hidden"
                      onChange={(e) => {
                        importMemory(e.target.files?.[0]);
                        e.target.value = '';
                      }}
                    />
                    <button type="button" className="btn-quiet h-7 px-2 text-xs" onClick={() => memoryFileRef.current?.click()}>
                      <Upload className="h-3.5 w-3.5" aria-hidden /> Import .md
                    </button>
                    {memory.trim() && (
                      <button
                        type="button"
                        className="btn-quiet h-7 px-2 text-xs text-danger/80 hover:text-danger"
                        onClick={() => {
                          setMemory('');
                          toast('Project memory cleared for this session.');
                        }}
                      >
                        Clear
                      </button>
                    )}
                  </div>
                </div>
                <textarea
                  id="memory"
                  value={memory}
                  onChange={(e) => setMemory(e.target.value)}
                  rows={6}
                  className="field resize-y font-mono text-xs leading-relaxed"
                  placeholder="# Overview, stakeholders, what you offer, constraints, decisions so far, deliverables…"
                />
              </div>
            )}
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label htmlFor="terms" className="label mb-0">
                Names &amp; terms to recognize {termList.length > 0 && <span className="tabular-nums">({termList.length})</span>}
              </label>
              <button type="button" className="btn-quiet h-7 px-2 text-xs" onClick={suggestTerms} disabled={!memory.trim() && !goal.trim()}>
                <WandSparkles className="h-3.5 w-3.5" aria-hidden /> Suggest from memory
              </button>
            </div>
            <input
              id="terms"
              value={terms}
              onChange={(e) => setTerms(e.target.value)}
              className="field"
              placeholder="People, products, acronyms: Priya, Acme, SOW…"
            />
            <p className="mt-1.5 text-xs text-muted">Helps transcription spell names and jargon right. Comma-separated, up to 50.</p>
          </div>

          <div>
            <p className="label flex items-center gap-1.5">
              <FileText className="h-3.5 w-3.5" aria-hidden /> Documents &amp; diagrams <span className="font-normal">(diagrams, slides, PNG/JPG/WebP, PDFs, proposals; or paste with ⌘V)</span>
            </p>
            <input ref={docsRef} type="file" multiple accept={ACCEPT} className="hidden" onChange={(e) => {
              addFiles(e.target.files);
              e.target.value = '';
            }} />
            <button
              type="button"
              onClick={() => docsRef.current?.click()}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
              className={`flex w-full items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-4 text-sm text-muted transition-colors hover:border-accent/60 hover:text-fg ${
                dragging ? 'border-accent bg-accent/5 text-fg' : 'border-line'
              }`}
            >
              <CloudUpload className="h-4 w-4" aria-hidden /> Drop diagrams/files here, click to browse, or press ⌘V to paste a screenshot
            </button>
            {files.length > 0 && (
              <ul className="mt-2 space-y-1">
                {files.map((f) => (
                  <li key={`${f.name}:${f.size}`} className="flex items-center gap-2 rounded-md bg-surface-2 px-2.5 py-1.5 text-xs">
                    <FileText className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
                    <span className="min-w-0 flex-1 truncate">{f.name}</span>
                    <span className="tabular-nums text-muted">{sizeLabel(f.size)}</span>
                    <button
                      type="button"
                      className="rounded p-0.5 text-muted hover:text-fg"
                      onClick={() => setFiles((prev) => prev.filter((x) => x !== f))}
                      aria-label={`Remove ${f.name}`}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
                <li className="px-1 pt-0.5 text-xs text-muted">
                  Diagrams, PDFs and long files are distilled once at start into a text briefing—zero extra latency during the live call ({sizeLabel(totalBytes)} total; limit 10 MB per
                  file, 14 MB overall).
                </li>
              </ul>
            )}
          </div>

          {shownError && (
            <div role="alert" className="rounded-lg border border-danger/40 bg-danger/10 px-3.5 py-2.5 text-sm">
              {shownError}
            </div>
          )}

          <div className="space-y-2.5 border-t border-line pt-5">
            <button type="submit" className="btn-primary h-11 w-full text-base" disabled={starting}>
              {starting ? (
                <>
                  <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden /> {files.length ? 'Reading your documents…' : 'Starting…'}
                </>
              ) : (
                <>
                  <Play className="h-4 w-4" aria-hidden /> {error ? 'Try again' : 'Start listening'}
                </>
              )}
            </button>
            <p className="text-center text-xs text-muted">
              {audioMode === 'native' ? (
                <>Mac System Audio captures your mic + Meet/Zoom/Teams directly with zero tab picker.</>
              ) : (
                <>
                  Chrome asks which tab to share: pick your meeting tab and keep <span className="text-fg">Also share tab audio</span> on.
                </>
              )}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-sm">
              <button type="button" className="btn-quiet h-8" onClick={() => start(false)} disabled={starting}>
                <Mic className="h-4 w-4" aria-hidden /> In the room? Start with mic only
              </button>
              <button type="button" className="btn-quiet h-8" onClick={onRehearse} disabled={starting}>
                <GeminiSparkle colored className="h-4 w-4" /> Rehearse with a sample meeting
              </button>
            </div>
          </div>
        </form>
  );

  if (embedded) return <div className="mx-auto max-w-2xl">{formNode}</div>;

  return (
    <div
      className="setup-glow min-h-screen"
      onPointerMove={(e) => {
        e.currentTarget.style.setProperty('--mx', `${e.clientX}px`);
        e.currentTarget.style.setProperty('--my', `${e.clientY}px`);
      }}
    >
      <div className="mx-auto flex max-w-2xl flex-col gap-5 px-5 pb-16 pt-8">
        <header className="flex items-center justify-between">
          <Logo />
          <ThemeSwitch />
        </header>

        <div className="space-y-1.5 pt-4">
          <h1 className="text-3xl font-semibold tracking-tight">Ready for your next meeting</h1>
          <p className="text-muted">
            Sidekick listens to the call, keeps a running ledger, and drafts what to say the moment someone asks you a question.
          </p>
        </div>

        {recovery}
        {formNode}
      </div>
    </div>
  );
}
