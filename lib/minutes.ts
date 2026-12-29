// Minutes download: the v3 document layout (minutes on top, raw transcript below)
// and filename pattern are kept, so new downloads look like the old ones.
import { formatDate } from './time.ts';

export function minutesDocument(notes: string, transcript: string): string {
  return `${notes}\n\n---\n\n# Raw Meeting Transcript\n\n${transcript}\n`;
}

/** Filesystem-safe name part (v3 rule: anything but [a-zA-Z0-9_-] becomes "_"). */
export function safeFilePart(text: string, fallback: string): string {
  const cleaned = text.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  return cleaned || fallback;
}

/** "Q3_Data_Platform_Review_2026-09-26.md" (local date). */
export function minutesFilename(title: string, nowMs: number): string {
  return `${safeFilePart(title, 'Meeting_Minutes')}_${formatDate(nowMs)}.md`;
}

export function transcriptFilename(projectName: string, nowMs: number): string {
  return `${safeFilePart(projectName, 'Meeting')}_transcript_${formatDate(nowMs)}.md`;
}

/** Browser only: save text as a file through a temporary object URL. */
export function downloadText(filename: string, text: string, type = 'text/markdown;charset=utf-8'): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
