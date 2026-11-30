import { useEffect, useRef } from 'react';
import { useStore } from '../store';
import { useNotes } from './useNotes';

const DEBOUNCE_MS = 800;
const MAX_WAIT_MS = 5000;

export function useAutoSave(path: string | null, content: string) {
  const { saveNote } = useNotes();
  const activeNoteColor = useStore((s) => s.activeNoteColor);
  const prevColorRef = useRef(activeNoteColor);

  // Track latest content via ref for the debounce timer (which fires 800ms later
  // and needs the most recent value). DO NOT use this ref in cleanup — by the
  // time cleanup runs, the render has already updated contentRef.current to the
  // NEW note's content, causing cross-note overwrites.
  const contentRef = useRef(content);
  contentRef.current = content;

  // Track the current path via ref (also updated in render body, before cleanup).
  // Used in cleanup to detect whether the user switched notes.
  const activePathRef = useRef(path);
  activePathRef.current = path;

  const dirtyRef = useRef(false);
  // When the current unsaved run of edits started (for MAX_WAIT_MS).
  const dirtySinceRef = useRef<number | null>(null);

  useEffect(() => {
    if (!path) return;

    const capturedPath = path;
    // Capture content in the closure at effect-registration time.
    // This is what cleanup must use — `content` here is the value from
    // the last render that triggered this effect, i.e. the correct content
    // for this note. contentRef.current would be wrong because the render
    // body updates it before cleanup runs.
    const capturedContent = content;

    const { contentDirty } = useStore.getState();
    if (contentDirty) {
      dirtyRef.current = true;
    }

    // Only arm the debounce timer when content is dirty (avoids spurious
    // writes on note load). The timer uses contentRef.current to capture
    // the most recent content at the moment it fires.
    // MAX_WAIT_MS caps how long continuous typing can defer a save, since each
    // keystroke resets the debounce.
    let timer: ReturnType<typeof setTimeout> | null = null;
    if (contentDirty) {
      if (dirtySinceRef.current === null) dirtySinceRef.current = Date.now();
      const untilMax = dirtySinceRef.current + MAX_WAIT_MS - Date.now();
      timer = setTimeout(() => {
        saveNote(capturedPath, contentRef.current);
        useStore.getState().setContentDirty(false);
        dirtyRef.current = false;
        dirtySinceRef.current = null;
      }, Math.max(0, Math.min(DEBOUNCE_MS, untilMax)));
    }

    return () => {
      if (timer !== null) clearTimeout(timer);

      // activePathRef.current is updated in the render body before this
      // cleanup runs. A mismatch means the user just switched notes.
      const switching = activePathRef.current !== capturedPath;

      // Only flush immediately on a note switch. A same-note content change
      // must NOT save here: this cleanup runs on every keystroke, and saving
      // (write_note + loadNotes) per keystroke made typing lag. The next
      // effect re-arms the debounce (contentDirty is still true), and the
      // unmount effect below flushes if the editor goes away.
      if (switching && dirtyRef.current) {
        // capturedContent is the closure snapshot for the OLD note —
        // contentRef.current has already been updated to the new note's content.
        saveNote(capturedPath, capturedContent);
        dirtyRef.current = false;
        dirtySinceRef.current = null;
        useStore.getState().setContentDirty(false);
      }
    };
  }, [content, path]);

  // Flush pending edits when the editor unmounts (e.g. switching to settings).
  // On unmount the refs still hold this note's path and latest content.
  useEffect(() => {
    return () => {
      if (dirtyRef.current && activePathRef.current) {
        saveNote(activePathRef.current, contentRef.current);
        dirtyRef.current = false;
        dirtySinceRef.current = null;
        useStore.getState().setContentDirty(false);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Immediate save for color changes (no debounce — metadata only)
  useEffect(() => {
    if (!path) return;
    if (activeNoteColor === prevColorRef.current) return;
    prevColorRef.current = activeNoteColor;

    const currentContent = useStore.getState().activeNoteContent;
    saveNote(path, currentContent);
    useStore.getState().setContentDirty(false);
  }, [activeNoteColor, path]);
}
