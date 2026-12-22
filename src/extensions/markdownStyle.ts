import {
  ViewPlugin,
  ViewUpdate,
  Decoration,
  DecorationSet,
  EditorView,
  WidgetType,
} from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { Range, EditorState, EditorSelection, StateField, StateEffect } from '@codemirror/state';
import { convertFileSrc } from '@tauri-apps/api/core';

// NOTE: Bold/italic (Mod-b, Mod-i) and line move (Alt-Arrow, Shift-Alt-Arrow)
// keybindings are defined in Editor.tsx to avoid duplicate Prec.highest() conflicts.

// ─── Note directory field ──────────────────────────────────────────────────
// Holds the directory of the currently active note file.
// Used to resolve relative image paths to asset:// URLs.
export const noteDirectoryField = StateField.define<string>({
  create: () => '',
  update: (value) => value,
});

interface ImageParams {
  path: string;
  w?: number;
  h?: number;
  fit?: 'contain' | 'cover';
  ox?: number; // object-position x (0-100%)
  oy?: number; // object-position y (0-100%)
}

function parseImageParams(rawSrc: string): ImageParams {
  const qIdx = rawSrc.indexOf('?');
  if (qIdx < 0) return { path: rawSrc };
  const path = rawSrc.slice(0, qIdx);
  const params = new URLSearchParams(rawSrc.slice(qIdx + 1));
  return {
    path,
    w: params.has('w') ? Number(params.get('w')) : undefined,
    h: params.has('h') ? Number(params.get('h')) : undefined,
    fit: (params.get('fit') as 'contain' | 'cover') || undefined,
    ox: params.has('ox') ? Number(params.get('ox')) : undefined,
    oy: params.has('oy') ? Number(params.get('oy')) : undefined,
  };
}

function serializeImageParams(path: string, p: Omit<ImageParams, 'path'>): string {
  const parts: string[] = [];
  if (p.w) parts.push(`w=${Math.round(p.w)}`);
  if (p.h) parts.push(`h=${Math.round(p.h)}`);
  if (p.fit && p.fit !== 'contain') parts.push(`fit=${p.fit}`);
  if (p.ox != null && p.ox !== 50) parts.push(`ox=${Math.round(p.ox)}`);
  if (p.oy != null && p.oy !== 50) parts.push(`oy=${Math.round(p.oy)}`);
  return parts.length ? `${path}?${parts.join('&')}` : path;
}

function resolveImageSrc(src: string, noteDir: string): string {
  // Strip query params before resolving path
  const { path } = parseImageParams(src);
  if (/^https?:\/\//.test(path) || /^data:/.test(path)) return path;
  if (!noteDir) return path;
  const cleaned = path.startsWith('./') ? path.slice(2) : path;
  const absolute = noteDir.replace(/\\/g, '/') + '/' + cleaned;
  return convertFileSrc(absolute);
}

// ─── Checkbox widget ────────────────────────────────────────────────────────

import { useStore } from '../store';

/** Check if sort_completed is enabled via Zustand store. */
function shouldSortCompleted(): boolean {
  return useStore.getState().config.sort_completed ?? true;
}

/** After marking a task as checked, move it to the bottom of its
 *  contiguous task block. Returns true if a move was dispatched. */
function moveCompletedToBottom(view: EditorView, lineNum: number): boolean {
  if (!shouldSortCompleted()) return false;
  const doc = view.state.doc;
  const line = doc.line(lineNum);

  // Only move if this line is now a checked task
  if (!/^\s*[-*+]\s\[[xX]\]/.test(line.text)) return false;

  // Find the end of the contiguous task block (checked, unchecked, waiting, or won't-do)
  let lastTaskLine = lineNum;
  for (let ln = lineNum + 1; ln <= doc.lines; ln++) {
    const l = doc.line(ln);
    if (/^\s*[-*+]\s\[[ xX\-\/]\]/.test(l.text)) {
      lastTaskLine = ln;
    } else {
      break;
    }
  }

  // Already at the bottom — nothing to do
  if (lastTaskLine === lineNum) return false;

  const textToMove = line.text;
  const lastLine = doc.line(lastTaskLine);

  // Single dispatch: delete the checked line and insert it after the last task line.
  // We replace the region from the checked line through the last task line with
  // the lines in between (minus the checked line) plus the checked line at the end.
  const linesBetween: string[] = [];
  for (let ln = lineNum + 1; ln <= lastTaskLine; ln++) {
    linesBetween.push(doc.line(ln).text);
  }
  linesBetween.push(textToMove);
  const newText = linesBetween.join('\n');

  // Place cursor at the text start of the next unchecked task so the
  // checkbox widget renders (cursor must be past the replace range).
  // Walk the reordered lines to find the first unchecked task.
  let cursorOffset = 0;
  let offset = 0;
  for (const lt of linesBetween) {
    const pm = lt.match(/^(\s*[-*+]\s\[[ \-\/]\]\s?)/); // unchecked, waiting or won't-do (not checked)
    if (pm) {
      cursorOffset = offset + pm[0].length;
      break;
    }
    const anyPm = lt.match(/^(\s*[-*+]\s\[[ xX\-\/]\]\s?)/);
    if (anyPm) {
      cursorOffset = offset + anyPm[0].length;
    }
    offset += lt.length + 1; // +1 for newline
  }

  view.dispatch({
    changes: { from: line.from, to: lastLine.to, insert: newText },
    selection: { anchor: line.from + cursorOffset },
  });
  return true;
}

type CheckboxState = 'unchecked' | 'checked' | 'paused' | 'wontdo' | 'question' | 'important' | 'star' | 'note';

// Tiny document icon for the note callout (no cross-platform text glyph exists).
const NOTE_ICON_SVG = `<svg width="9" height="11" viewBox="0 0 9 11" fill="none" xmlns="http://www.w3.org/2000/svg">
  <path d="M1 1h4.5L8 3.5V10H1V1z" stroke="currentColor" stroke-width="1" stroke-linejoin="round"/>
  <path d="M5.5 1v2.5H8" stroke="currentColor" stroke-width="1" stroke-linejoin="round"/>
  <path d="M2.75 5.75h3.5M2.75 7.75h3.5" stroke="currentColor" stroke-width="1" stroke-linecap="round"/>
</svg>`;

// Per-state rendering: CSS modifier class + glyph (or SVG) shown inside the box.
const CHECKBOX_APPEARANCE: Record<CheckboxState, { cls: string; glyph: string; svg?: string }> = {
  unchecked: { cls: '',                     glyph: ''  },
  checked:   { cls: 'md-checkbox--checked',   glyph: '✓' },
  paused:    { cls: 'md-checkbox--paused',    glyph: ''  },
  wontdo:    { cls: 'md-checkbox--wontdo',    glyph: '—' },
  question:  { cls: 'md-checkbox--question',  glyph: '?' },
  important: { cls: 'md-checkbox--important', glyph: '!' },
  star:      { cls: 'md-checkbox--star',      glyph: '★' },
  note:      { cls: 'md-checkbox--note',      glyph: '', svg: NOTE_ICON_SVG },
};

// Callout states are annotations, not to-dos — they get no click behavior.
const CALLOUT_STATES = new Set<CheckboxState>(['question', 'important', 'star', 'note']);

// Task markers the Lezer parser does NOT recognize (it only parses [ ] and [x]).
// These are detected via a manual line scan below. `strike` dims + strikes the
// line text (for "won't do"). To add a state: add a row here, a row in
// CHECKBOX_APPEARANCE above, and a `.md-checkbox--<cls>` rule in index.css.
const EXTENDED_TASK_MARKERS: Record<string, { state: CheckboxState; strike: boolean }> = {
  '-': { state: 'wontdo',    strike: true  },
  '/': { state: 'paused',    strike: false },
  '?': { state: 'question',  strike: false },
  '!': { state: 'important', strike: false },
  '*': { state: 'star',      strike: false },
  '=': { state: 'note',      strike: false },
};

class CheckboxWidget extends WidgetType {
  constructor(readonly state: CheckboxState, readonly pos: number) {
    super();
  }
  toDOM(view: EditorView) {
    const span = document.createElement('span');
    const appearance = CHECKBOX_APPEARANCE[this.state];
    span.className = `md-checkbox ${appearance.cls}`.trimEnd();
    const box = document.createElement('span');
    box.className = 'md-checkbox-box';
    if (appearance.svg) {
      box.innerHTML = appearance.svg;
    } else {
      box.textContent = appearance.glyph;
    }
    span.appendChild(box);
    // Callouts (?, !, *, =) are annotations, not to-dos — no click behavior.
    if (CALLOUT_STATES.has(this.state)) return span;
    // Click cycles the standard states (unchecked → checked → waiting → won't do → unchecked).
    span.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const line = view.state.doc.lineAt(this.pos);
      const text = line.text;
      const match = text.match(/^(\s*[-*+]\s)\[[ xX\-\/]\]/);
      if (match) {
        const from = line.from + match[1].length;
        const next = this.state === 'unchecked' ? '[x]'
                   : this.state === 'checked' ? '[/]'
                   : this.state === 'paused' ? '[-]'
                   : '[ ]'; // wontdo → unchecked
        view.dispatch({ changes: { from, to: from + 3, insert: next } });
        // Move to bottom of task block when it becomes checked
        if (next === '[x]') {
          const lineNum = view.state.doc.lineAt(this.pos).number;
          moveCompletedToBottom(view, lineNum);
        }
      }
    });
    return span;
  }
  eq(other: CheckboxWidget) {
    return this.state === other.state && this.pos === other.pos;
  }
}

// ─── Bullet widget ──────────────────────────────────────────────────────────
// Renders a * list marker as a proper bullet. Only * lists get this treatment;
// - and + stay raw text (plain - lines double as freeform dashes/tasks).

class BulletWidget extends WidgetType {
  toDOM() {
    const span = document.createElement('span');
    span.className = 'md-bullet';
    span.textContent = '•';
    return span;
  }
  eq() {
    return true;
  }
}

// ─── Collapse caret widget ──────────────────────────────────────────────────
// Decorative caret shown on divider lines. Renders via position:absolute CSS
// so it doesn't affect CM6 text measurement. No click handler yet.

class CaretWidget extends WidgetType {
  constructor(readonly lineFrom: number, readonly collapsed: boolean) { super(); }
  toDOM(view: EditorView) {
    const span = document.createElement('span');
    span.className = `md-collapse-caret${this.collapsed ? ' md-collapse-caret--collapsed' : ''}`;
    span.innerHTML = `<svg width="20" height="10" viewBox="0 0 12 6" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M1 5L6 1L11 5" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`;
    // Use 'mousedown' + preventDefault to stop CM6 from placing cursor on divider
    span.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const line = view.state.doc.lineAt(this.lineFrom);
      const text = line.text.trim();
      let insert: string | null = null;
      if (/^-\^-$/.test(text)) { insert = '---'; }
      else if (/^-{3,}$/.test(text)) { insert = '-^-'; }
      else if (/^=\^=$/.test(text)) { insert = '==='; }
      else if (/^={3,}$/.test(text)) { insert = '=^='; }
      if (insert) {
        const doc = view.state.doc;
        const cursorLine = doc.lineAt(this.lineFrom).number > 1
          ? doc.line(doc.lineAt(this.lineFrom).number - 1)
          : null;
        const anchor = cursorLine ? cursorLine.to : line.from;
        view.dispatch({
          changes: { from: line.from, to: line.to, insert },
          selection: { anchor },
        });
      }
    });
    return span;
  }
  eq(other: CaretWidget) {
    return this.lineFrom === other.lineFrom && this.collapsed === other.collapsed;
  }
}

// ─── Horizontal rule widget ─────────────────────────────────────────────────

// @ts-ignore — kept for future collapsible divider feature
class HrWidget extends WidgetType {
  constructor(readonly collapsed: boolean, readonly lineFrom: number) {
    super();
  }
  toDOM(view: EditorView) {
    const wrapper = document.createElement('span');
    wrapper.className = `md-hr ${this.collapsed ? 'md-hr--collapsed' : ''}`;

    // Click anywhere on the divider to toggle collapse
    wrapper.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const line = view.state.doc.lineAt(this.lineFrom);
      const text = line.text.trim();
      if (/^---\^$/.test(text)) {
        view.dispatch({ changes: { from: line.from, to: line.to, insert: '---' } });
      } else if (/^-{3,}$/.test(text)) {
        view.dispatch({ changes: { from: line.from, to: line.to, insert: '---^' } });
      }
    });

    const left = document.createElement('span');
    left.className = 'md-hr-line';
    wrapper.appendChild(left);

    const caret = document.createElement('span');
    caret.className = 'md-hr-caret';
    caret.innerHTML = `<svg width="12" height="6" viewBox="0 0 12 6" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M1 5L6 1L11 5" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`;
    wrapper.appendChild(caret);

    const right = document.createElement('span');
    right.className = 'md-hr-line';
    wrapper.appendChild(right);

    return wrapper;
  }
  eq(other: HrWidget) {
    return this.collapsed === other.collapsed && this.lineFrom === other.lineFrom;
  }
}

// ─── Super divider widget (===) ─────────────────────────────────────────────

// @ts-ignore — kept for future collapsible divider feature
class SuperHrWidget extends WidgetType {
  constructor(readonly collapsed: boolean, readonly lineFrom: number) {
    super();
  }
  toDOM(view: EditorView) {
    const wrapper = document.createElement('span');
    wrapper.className = `md-super-hr ${this.collapsed ? 'md-super-hr--collapsed' : ''}`;

    // Click anywhere on the super divider to toggle collapse
    wrapper.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const line = view.state.doc.lineAt(this.lineFrom);
      const text = line.text.trim();
      if (/^===\^$/.test(text)) {
        view.dispatch({ changes: { from: line.from, to: line.to, insert: '===' } });
      } else if (/^={3,}$/.test(text)) {
        view.dispatch({ changes: { from: line.from, to: line.to, insert: '===^' } });
      }
    });

    // Two rows: top has caret, bottom has matching spacer
    for (let i = 0; i < 2; i++) {
      const row = document.createElement('span');
      row.className = 'md-super-hr-row';

      const left = document.createElement('span');
      left.className = 'md-hr-line';
      row.appendChild(left);

      const gap = document.createElement('span');
      if (i === 0) {
        gap.className = 'md-hr-caret md-super-hr-caret';
        gap.innerHTML = `<svg width="12" height="6" viewBox="0 0 12 6" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M1 5L6 1L11 5" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>`;
      } else {
        gap.className = 'md-super-hr-spacer';
      }
      row.appendChild(gap);

      const right = document.createElement('span');
      right.className = 'md-hr-line';
      row.appendChild(right);

      wrapper.appendChild(row);
    }

    return wrapper;
  }
  eq(other: SuperHrWidget) {
    return this.collapsed === other.collapsed && this.lineFrom === other.lineFrom;
  }
}

// ─── Image widget ───────────────────────────────────────────────────────────

class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly rawSrc: string,
    readonly w?: number,
    readonly h?: number,
    readonly fit: 'contain' | 'cover' = 'contain',
    readonly ox: number = 50,
    readonly oy: number = 50,
    private readonly viewGetter?: () => EditorView | null,
  ) {
    super();
  }

  private dispatchUpdate(img: HTMLElement) {
    const view = this.viewGetter?.();
    if (!view) return;
    const finalW = img.offsetWidth;
    const finalH = img.offsetHeight;
    const finalFit = (img.style.objectFit || this.fit) as 'contain' | 'cover';
    const pos = img.style.objectPosition || `${this.ox}% ${this.oy}%`;
    const [oxStr, oyStr] = pos.split(/\s+/);
    const finalOx = parseFloat(oxStr) || 50;
    const finalOy = parseFloat(oyStr) || 50;

    const { path } = parseImageParams(this.rawSrc);
    const newRawSrc = serializeImageParams(path, {
      w: finalW, h: finalH, fit: finalFit,
      ox: finalOx, oy: finalOy,
    });
    const doc = view.state.doc.toString();
    const escaped = this.rawSrc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`!\\[([^\\]]*)\\]\\(${escaped}\\)`);
    const match = regex.exec(doc);
    if (match) {
      view.dispatch({
        changes: { from: match.index, to: match.index + match[0].length, insert: `![${match[1]}](${newRawSrc})` },
      });
    }
  }

  toDOM() {
    const wrapper = document.createElement('div');
    wrapper.className = 'md-image-wrapper';
    wrapper.dataset.rawSrc = this.rawSrc;

    const img = document.createElement('img');
    img.className = 'md-image';
    img.src = this.src;
    img.alt = this.alt;
    if (this.w) { img.style.width = `${this.w}px`; img.style.maxWidth = '100%'; }
    if (this.h) img.style.height = `${this.h}px`;
    if (this.fit === 'cover') {
      img.style.objectFit = 'cover';
      img.style.objectPosition = `${this.ox}% ${this.oy}%`;
      img.style.cursor = 'grab';
    }
    img.onerror = () => { wrapper.style.display = 'none'; };

    // Pan interaction for cover mode
    if (this.fit === 'cover') {
      img.addEventListener('pointerdown', (e) => {
        if ((e.target as HTMLElement).classList.contains('md-image-handle')) return;
        e.preventDefault();
        img.setPointerCapture(e.pointerId);
        img.style.cursor = 'grabbing';
        const startX = e.clientX;
        const startY = e.clientY;
        const startPos = img.style.objectPosition || `${this.ox}% ${this.oy}%`;
        const [sxStr, syStr] = startPos.split(/\s+/);
        const startOx = parseFloat(sxStr) || 50;
        const startOy = parseFloat(syStr) || 50;
        // Scale mouse movement to percentage (relative to image display size)
        const imgW = img.offsetWidth;
        const imgH = img.offsetHeight;

        const onMove = (ev: PointerEvent) => {
          const dx = ev.clientX - startX;
          const dy = ev.clientY - startY;
          // Move ~1% per 2px of mouse movement
          const newOx = Math.max(0, Math.min(100, startOx - (dx / imgW) * 100));
          const newOy = Math.max(0, Math.min(100, startOy - (dy / imgH) * 100));
          img.style.objectPosition = `${newOx}% ${newOy}%`;
        };
        const onUp = () => {
          img.style.cursor = 'grab';
          img.removeEventListener('pointermove', onMove);
          img.removeEventListener('pointerup', onUp);
          this.dispatchUpdate(img);
        };
        img.addEventListener('pointermove', onMove);
        img.addEventListener('pointerup', onUp);
      });
    }
    // Inner container for img + resize handles (caption stays outside)
    const imgContainer = document.createElement('div');
    imgContainer.className = 'md-image-container';
    imgContainer.appendChild(img);
    wrapper.appendChild(imgContainer);

    // Resize handles (positioned relative to imgContainer)
    const handles = [
      { cls: 'md-image-handle--se md-image-handle--corner', mode: 'corner' as const },
      { cls: 'md-image-handle--sw md-image-handle--corner', mode: 'corner' as const },
      { cls: 'md-image-handle--ne md-image-handle--corner', mode: 'corner' as const },
      { cls: 'md-image-handle--nw md-image-handle--corner', mode: 'corner' as const },
      { cls: 'md-image-handle--n', mode: 'height' as const },
      { cls: 'md-image-handle--s', mode: 'height' as const },
      { cls: 'md-image-handle--e', mode: 'width' as const },
      { cls: 'md-image-handle--w', mode: 'width' as const },
    ];

    for (const { cls, mode } of handles) {
      const handle = document.createElement('div');
      handle.className = `md-image-handle ${cls}`;
      handle.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        handle.setPointerCapture(e.pointerId);

        const startX = e.clientX;
        const startY = e.clientY;
        const startW = img.offsetWidth;
        const startH = img.offsetHeight;
        const aspect = startW / startH;
        const maxW = imgContainer.parentElement?.parentElement?.clientWidth ?? 600;
        const isLeft = cls.includes('nw') || cls.includes('sw') || cls.includes('--w');
        const isTop = cls.includes('nw') || cls.includes('ne') || cls.includes('--n');

        const onMove = (ev: PointerEvent) => {
          const dx = (isLeft ? -(ev.clientX - startX) : (ev.clientX - startX));
          const dy = (isTop ? -(ev.clientY - startY) : (ev.clientY - startY));

          let newW = startW;
          let newH = startH;

          if (mode === 'corner') {
            newW = Math.max(50, Math.min(maxW, startW + dx));
            newH = newW / aspect;
          } else if (mode === 'width') {
            newW = Math.max(50, Math.min(maxW, startW + dx));
            newH = startH; // keep height, change fit to cover if needed
          } else if (mode === 'height') {
            newH = Math.max(30, startH + dy);
            newW = startW;
          }

          img.style.width = `${Math.round(newW)}px`;
          img.style.height = `${Math.round(newH)}px`;
          img.style.maxWidth = '100%';
          // Auto-switch to cover when width != natural aspect
          if (mode !== 'corner') img.style.objectFit = 'cover';
        };

        const onUp = () => {
          handle.removeEventListener('pointermove', onMove);
          handle.removeEventListener('pointerup', onUp);
          this.dispatchUpdate(img);
        };

        handle.addEventListener('pointermove', onMove);
        handle.addEventListener('pointerup', onUp);
      });
      imgContainer.appendChild(handle);
    }

    if (this.alt) {
      const caption = document.createElement('span');
      caption.className = 'md-image-caption';
      caption.textContent = this.alt;
      wrapper.appendChild(caption);
    }
    return wrapper;
  }

  eq(other: ImageWidget) {
    return this.src === other.src && this.alt === other.alt
      && this.w === other.w && this.h === other.h && this.fit === other.fit
      && this.ox === other.ox && this.oy === other.oy;
  }
}

// ─── Node types we care about ────────────────────────────────────────────────

const HEADING_TYPES = new Set([
  'ATXHeading1', 'ATXHeading2', 'ATXHeading3',
  'ATXHeading4', 'ATXHeading5', 'ATXHeading6',
]);

const INLINE_MARK_TYPES: Record<string, string> = {
  StrongEmphasis: 'md-bold',
  Emphasis: 'md-italic',
  Strikethrough: 'md-strikethrough',
  InlineCode: 'md-inline-code',
};

// ─── Helper: is cursor on this line? ─────────────────────────────────────────

function cursorOnLine(view: EditorView, lineFrom: number, lineTo: number): boolean {
  const sel = view.state.selection;
  for (const range of sel.ranges) {
    const cursorLine = view.state.doc.lineAt(range.head);
    const nodeStartLine = view.state.doc.lineAt(lineFrom);
    const nodeEndLine = view.state.doc.lineAt(Math.min(lineTo, view.state.doc.length));
    if (cursorLine.number >= nodeStartLine.number && cursorLine.number <= nodeEndLine.number) {
      return true;
    }
  }
  return false;
}

function cursorInRange(view: EditorView, from: number, to: number): boolean {
  const sel = view.state.selection;
  for (const range of sel.ranges) {
    if (range.head >= from && range.head <= to) return true;
  }
  return false;
}

// ─── Shared: compute active collapsed ranges ─────────────────────────────────
// Both the tree walk and the collapse plugin need to know which ranges are
// actively collapsed. This pure function computes them from the editor state.

function getActiveCollapsedRanges(state: EditorState): { from: number; to: number }[] {
  const doc = state.doc;
  const ranges: { from: number; to: number }[] = [];
  const cursorLineNum = doc.lineAt(state.selection.main.head).number;

  for (let ln = 1; ln <= doc.lines; ln++) {
    const line = doc.line(ln);
    const trimmed = line.text.trim();
    const isRegularCollapse = /^-\^-$/.test(trimmed);
    const isSuperCollapse = /^=\^=$/.test(trimmed);
    if (isRegularCollapse || isSuperCollapse) {
      let endPos = doc.length;
      // Regular divider: collapse until next divider (any kind)
      // Super divider: collapse EVERYTHING to end of note
      if (isRegularCollapse) {
        for (let search = ln + 1; search <= doc.lines; search++) {
          const sl = doc.line(search);
          const st = sl.text.trim();
          if (/^-{3,}$/.test(st) || /^-\^-$/.test(st) || /^={3,}$/.test(st) || /^=\^=$/.test(st)) {
            endPos = sl.from;
            break;
          }
        }
      }
      if (line.to < endPos) {
        const firstCollapsedLine = doc.lineAt(Math.min(line.to + 1, doc.length)).number;
        const lastCollapsedLine = doc.lineAt(Math.min(endPos, doc.length)).number;
        const cursorInside = cursorLineNum >= firstCollapsedLine && cursorLineNum <= lastCollapsedLine;
        if (!cursorInside) {
          ranges.push({ from: line.to, to: endPos });
        }
      }
    }
  }
  return ranges;
}

// ─── Build decorations ───────────────────────────────────────────────────────

function isInExcludedRange(pos: number, ranges: { from: number; to: number }[]): boolean {
  return ranges.some((r) => pos >= r.from && pos < r.to);
}

function buildDecorations(view: EditorView): DecorationSet {
  const decorations: Range<Decoration>[] = [];
  const excludedRanges: { from: number; to: number }[] = [];
  const doc = view.state.doc;
  const hideCompleted = view.state.field(hideCompletedField);

  // ── Main pass: Lezer tree walk ──────────────────────────────────────────
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from,
      to,
      enter(node) {
        const type = node.type.name;

        // ── Headings ──────────────────────────────────────────────
        if (HEADING_TYPES.has(type)) {
          const level = parseInt(type.slice(-1));
          const lineStart = doc.lineAt(node.from).from;

          // Apply heading style to the whole line
          decorations.push(
            Decoration.line({ class: `md-h${level}` }).range(lineStart)
          );

          // Hide the "# " prefix when cursor is not on this line
          if (!cursorOnLine(view, node.from, node.to)) {
            // Find the HeaderMark child (the "###" part)
            let markEnd = node.from;
            const cursor = node.node.cursor();
            if (cursor.firstChild()) {
              do {
                if (cursor.type.name === 'HeaderMark') {
                  markEnd = cursor.to;
                  // Include the space after the mark
                  if (markEnd < doc.length && doc.sliceString(markEnd, markEnd + 1) === ' ') {
                    markEnd++;
                  }
                  break;
                }
              } while (cursor.nextSibling());
            }
            if (markEnd > node.from) {
              decorations.push(
                Decoration.replace({}).range(node.from, markEnd)
              );
            }
          }
          excludedRanges.push({ from: node.from, to: node.to });
          return false; // don't descend into heading children
        }

        // ── Bold / Italic / Strikethrough / Inline code ───────────
        if (type in INLINE_MARK_TYPES) {
          const className = INLINE_MARK_TYPES[type];

          decorations.push(
            Decoration.mark({ class: className }).range(node.from, node.to)
          );

          // Exclude inline code from hashtag scanning
          if (type === 'InlineCode') {
            excludedRanges.push({ from: node.from, to: node.to });
          }

          // Hide syntax marks when cursor is not in range
          if (!cursorInRange(view, node.from, node.to)) {
            const cursor = node.node.cursor();
            if (cursor.firstChild()) {
              do {
                const childType = cursor.type.name;
                if (
                  childType === 'EmphasisMark' ||
                  childType === 'StrikethroughMark' ||
                  childType === 'CodeMark'
                ) {
                  decorations.push(
                    Decoration.replace({}).range(cursor.from, cursor.to)
                  );
                }
              } while (cursor.nextSibling());
            }
          }
          return false;
        }

        // ── Links ─────────────────────────────────────────────────
        if (type === 'Link') {
          // An extended task marker ([-], [?], [!], [*], [=]) at the start of
          // a list item parses as a shortcut-reference Link. Skip it here so
          // its brackets stay visible when the cursor suppresses the checkbox
          // widget; the extended-marker scan below handles rendering.
          const linkLine = doc.lineAt(node.from);
          const markerMatch = linkLine.text.match(/^(\s*)([-*+]\s)\[([-?!*=])\]/);
          if (markerMatch && node.from === linkLine.from + markerMatch[1].length + markerMatch[2].length) {
            return false;
          }
          excludedRanges.push({ from: node.from, to: node.to });
          if (!cursorInRange(view, node.from, node.to)) {
            // Find link text and URL parts
            const cursor = node.node.cursor();
            let linkTextFrom = -1, linkTextTo = -1;
            let urlTo = -1;

            if (cursor.firstChild()) {
              do {
                if (cursor.type.name === 'LinkMark') {
                  // [ or ] or ( or )
                  const mark = doc.sliceString(cursor.from, cursor.to);
                  if (mark === '[') linkTextFrom = cursor.to;
                  if (mark === ']') linkTextTo = cursor.from;
                }
                if (cursor.type.name === 'URL') {
                  urlTo = cursor.to;
                }
              } while (cursor.nextSibling());
            }

            if (linkTextFrom >= 0 && linkTextTo >= 0) {
              // Style the link text
              decorations.push(
                Decoration.mark({ class: 'md-link' }).range(linkTextFrom, linkTextTo)
              );
              // Hide [ before text
              decorations.push(
                Decoration.replace({}).range(node.from, linkTextFrom)
              );
              // Hide ](url) after text
              if (urlTo >= 0) {
                decorations.push(
                  Decoration.replace({}).range(linkTextTo, node.to)
                );
              }
            }
          } else {
            // Cursor is in the link — just style it
            decorations.push(
              Decoration.mark({ class: 'md-link-raw' }).range(node.from, node.to)
            );
          }
          return false;
        }

        // ── Blockquotes ───────────────────────────────────────────
        if (type === 'Blockquote') {
          // Style each line in the blockquote
          const startLine = doc.lineAt(node.from);
          const endLine = doc.lineAt(Math.min(node.to, doc.length));
          for (let ln = startLine.number; ln <= endLine.number; ln++) {
            const line = doc.line(ln);
            decorations.push(
              Decoration.line({ class: 'md-blockquote' }).range(line.from)
            );
            // Hide the "> " prefix when cursor is not on the blockquote
            if (!cursorOnLine(view, node.from, node.to)) {
              const text = line.text;
              const match = text.match(/^>\s?/);
              if (match) {
                decorations.push(
                  Decoration.replace({}).range(line.from, line.from + match[0].length)
                );
              }
            }
          }
          return false;
        }

        // ── Fenced code blocks ────────────────────────────────────
        if (type === 'FencedCode') {
          excludedRanges.push({ from: node.from, to: node.to });
          const startLine = doc.lineAt(node.from);
          const endLine = doc.lineAt(Math.min(node.to, doc.length));
          for (let ln = startLine.number; ln <= endLine.number; ln++) {
            const line = doc.line(ln);
            decorations.push(
              Decoration.line({ class: 'md-code-block' }).range(line.from)
            );
          }
          // Hide ``` fences when cursor is not in the block
          if (!cursorInRange(view, node.from, node.to)) {
            // Hide opening fence line
            decorations.push(
              Decoration.replace({}).range(startLine.from, startLine.to + 1)
            );
            // Hide closing fence line (if it exists and is different from start)
            if (endLine.number > startLine.number) {
              const closingFrom = endLine.from > 0 ? endLine.from - 1 : endLine.from;
              decorations.push(
                Decoration.replace({}).range(closingFrom, endLine.to)
              );
            }
          }
          return false;
        }

        // ── Images ────────────────────────────────────────────────
        if (type === 'Image') {
          excludedRanges.push({ from: node.from, to: node.to });
          if (!cursorInRange(view, node.from, node.to)) {
            const text = doc.sliceString(node.from, node.to);
            const match = text.match(/^!\[([^\]]*)\]\(([^)]+)\)/);
            if (match) {
              const [, alt, rawSrc] = match;
              const noteDir = view.state.field(noteDirectoryField, false) ?? '';
              const src = resolveImageSrc(rawSrc, noteDir);
              const params = parseImageParams(rawSrc);
              decorations.push(
                Decoration.replace({
                  widget: new ImageWidget(
                    src, alt, rawSrc,
                    params.w, params.h, params.fit || 'contain',
                    params.ox ?? 50, params.oy ?? 50,
                    () => view,
                  ),
                }).range(node.from, node.to)
              );
            }
          } else {
            decorations.push(
              Decoration.mark({ class: 'md-link-raw' }).range(node.from, node.to)
            );
          }
          return false;
        }

        // ── Horizontal rule ──────────────────────────────────────
        // Use Decoration.line (not Decoration.replace) so the line stays
        // navigable — cursor can land on it, clicks work, arrow keys don't
        // skip over it.  The visual divider is rendered via CSS ::after.
        if (type === 'HorizontalRule') {
          return false; // All divider rendering handled in divider scan below
        }

        // ── Bullet list markers (* only) ──────────────────────────
        if (type === 'ListMark') {
          if (doc.sliceString(node.from, node.to) !== '*') return;
          const line = doc.lineAt(node.from);
          // Task/callout lines are owned by the checkbox widget — their
          // replace range covers the list mark, so decorating it too would
          // create overlapping replaces.
          if (/^\s*[-*+]\s\[[ xX\-?!*=]\]\s/.test(line.text)) return;
          if (!cursorInRange(view, node.from, node.to)) {
            decorations.push(
              Decoration.replace({ widget: new BulletWidget() }).range(node.from, node.to)
            );
          }
          return;
        }

        // ── Task list items ───────────────────────────────────────
        if (type === 'TaskMarker') {
          const text = doc.sliceString(node.from, node.to);
          const cbState: CheckboxState = (text.includes('x') || text.includes('X')) ? 'checked' : 'unchecked';
          const line = doc.lineAt(node.from);
          const lineText = line.text;
          const prefixMatch = lineText.match(/^(\s*)([-*+]\s)/);
          const replaceFrom = prefixMatch ? line.from + prefixMatch[1].length : node.from;

          // Show raw syntax when cursor is inside the prefix/marker area.
          // Replace is atomic so left-arrow jumps to replaceFrom; the plugin
          // rebuilds on every selection change to catch same-line movement.
          if (!cursorInRange(view, replaceFrom, node.to)) {
            decorations.push(
              Decoration.replace({ widget: new CheckboxWidget(cbState, node.from) }).range(
                replaceFrom,
                node.to
              )
            );
          }
        }
      },
    });
  }

  // ── Extended task markers ([-], [/], [?], [!], [*], [=]): not recognized by the
  //    Lezer parser (it handles [ ] and [x]), so we scan visible lines manually.
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos < to;) {
      const line = doc.lineAt(pos);
      const match = line.text.match(/^(\s*)([-*+]\s)\[([-\/?!*=])\](\s)/);
      const info = match ? EXTENDED_TASK_MARKERS[match[3]] : undefined;
      if (match && info) {
        const markerStart = line.from + match[1].length + match[2].length;
        const replaceFrom = line.from + match[1].length;
        const replaceTo = markerStart + 3; // "[X]"
        if (!cursorInRange(view, replaceFrom, replaceTo)) {
          decorations.push(
            Decoration.replace({ widget: new CheckboxWidget(info.state, markerStart) }).range(
              replaceFrom,
              replaceTo
            )
          );
        }
        // Strikethrough + dim only for "won't do" ([-]); callouts stay normal.
        if (info.strike) {
          decorations.push(
            Decoration.line({ class: 'md-task-wontdo' }).range(line.from)
          );
        }
      }
      pos = line.to + 1;
    }
  }

  // ── Task-line hanging indent: wrapped lines align under the first line's
  //    text (past the checkbox) instead of wrapping back under the checkbox.
  //    Applies to every task state ([ ] [x] [-] [/] [?] [!]); CSS does the work.
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos < to;) {
      const line = doc.lineAt(pos);
      if (/^\s*[-*+]\s\[[ xX/\-?!]\]\s/.test(line.text)) {
        decorations.push(
          Decoration.line({ class: 'md-task-line' }).range(line.from)
        );
      }
      pos = line.to + 1;
    }
  }

  // ── Highlight scan: ==text== (not recognized by Lezer) ──────────────────
  {
    const highlightRe = /==([^=\n]+)==/g;
    for (const { from: rangeFrom, to: rangeTo } of view.visibleRanges) {
      const text = doc.sliceString(rangeFrom, rangeTo);
      let m;
      while ((m = highlightRe.exec(text)) !== null) {
        const matchFrom = rangeFrom + m.index;
        const matchTo = matchFrom + m[0].length;
        const innerFrom = matchFrom + 2;
        const innerTo = matchTo - 2;
        // Apply highlight mark to inner text
        decorations.push(
          Decoration.mark({ class: 'md-highlight' }).range(innerFrom, innerTo)
        );
        // Hide == markers when cursor is not in range
        if (!cursorInRange(view, matchFrom, matchTo)) {
          decorations.push(Decoration.replace({}).range(matchFrom, innerFrom));
          decorations.push(Decoration.replace({}).range(innerTo, matchTo));
        }
      }
    }
  }

  // ── Hashtag/tag scan: #word (not recognized by Lezer) ────────────────────
  {
    const tagRe = /(^|[\s])#([\w][\w-]*)/gm;
    for (const { from: rangeFrom, to: rangeTo } of view.visibleRanges) {
      const text = doc.sliceString(rangeFrom, rangeTo);
      let m;
      while ((m = tagRe.exec(text)) !== null) {
        const hashStart = rangeFrom + m.index + m[1].length;
        const tagEnd = hashStart + 1 + m[2].length;
        if (isInExcludedRange(hashStart, excludedRanges)) continue;
        decorations.push(
          Decoration.mark({ class: 'md-tag' }).range(hashStart, tagEnd)
        );
        // Hide the # when cursor is not in range
        if (!cursorInRange(view, hashStart, tagEnd)) {
          decorations.push(Decoration.replace({}).range(hashStart, hashStart + 1));
        }
      }
    }
  }

  // ── Divider scan: ===, ===^, ---^ (not recognized by Lezer)
  // Uses Decoration.line + CSS + caret widget. No Decoration.replace for content.
  // NEVER use margin on .cm-line — use padding only.
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos < to;) {
      const line = doc.lineAt(pos);
      const trimmed = line.text.trim();

      if (!cursorOnLine(view, line.from, line.to)) {
        // === expanded super divider
        if (/^={3,}$/.test(trimmed)) {
          decorations.push(
            Decoration.line({ class: 'md-super-hr-rendered' }).range(line.from)
          );
          decorations.push(
            Decoration.widget({ widget: new CaretWidget(line.from, false), side: -1 }).range(line.from)
          );
        }
        // =^= collapsed super divider
        else if (/^=\^=$/.test(trimmed)) {
          decorations.push(
            Decoration.line({ class: 'md-super-hr-rendered' }).range(line.from)
          );
          decorations.push(
            Decoration.widget({ widget: new CaretWidget(line.from, true), side: -1 }).range(line.from)
          );
        }
        // -^- collapsed regular divider
        else if (/^-\^-$/.test(trimmed)) {
          decorations.push(
            Decoration.line({ class: 'md-hr-rendered' }).range(line.from)
          );
          decorations.push(
            Decoration.widget({ widget: new CaretWidget(line.from, true), side: -1 }).range(line.from)
          );
        }
        // --- expanded regular divider (moved from HorizontalRule tree handler
        // to avoid Lezer parse timing issues after -^- → --- edits)
        else if (/^-{3,}$/.test(trimmed)) {
          decorations.push(
            Decoration.line({ class: 'md-hr-rendered' }).range(line.from)
          );
          decorations.push(
            Decoration.widget({ widget: new CaretWidget(line.from, false), side: -1 }).range(line.from)
          );
        }
      }

      pos = line.to + 1;
    }
  }

  // ── Hide completed tasks (when toggled) ─────────────────────────────────
  // "full" mode completely hides; default dims to near-zero opacity.
  if (hideCompleted) {
    const full = useStore.getState().config.hide_completed_full ?? false;
    const cls = full ? 'md-hidden-task-full' : 'md-hidden-task';
    for (const { from, to } of view.visibleRanges) {
      for (let pos = from; pos < to;) {
        const line = doc.lineAt(pos);
        // Match checked "- [x]" and won't-do "- [-]" tasks
        if (/^\s*[-*+]\s\[[xX\-]\]/.test(line.text)) {
          decorations.push(
            Decoration.line({ class: cls }).range(line.from)
          );
        }
        pos = line.to + 1;
      }
    }
  }

  // Sort decorations by position (required by CM6)
  decorations.sort((a, b) => a.from - b.from || a.value.startSide - b.value.startSide);

  return Decoration.set(decorations, true);
}

// ─── Hide completed tasks ────────────────────────────────────────────────────

const toggleHideCompletedEffect = StateEffect.define<boolean>();

const hideCompletedField = StateField.define<boolean>({
  create() { return localStorage.getItem('hideCompleted') === 'true'; },
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(toggleHideCompletedEffect)) return e.value;
    }
    return value;
  },
});

/** Toggle hide-completed from a CM6 keymap command */
export function toggleHideCompleted(view: EditorView): boolean {
  const current = view.state.field(hideCompletedField);
  view.dispatch({ effects: toggleHideCompletedEffect.of(!current) });
  return true;
}

/** Set hide-completed to a specific value (for restoring persisted state) */
export function setHideCompletedState(view: EditorView, value: boolean): void {
  const current = view.state.field(hideCompletedField);
  if (current !== value) {
    view.dispatch({ effects: toggleHideCompletedEffect.of(value) });
  }
}

// ─── Plugin ──────────────────────────────────────────────────────────────────

const livePreviewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    prevHead: number;
    constructor(view: EditorView) {
      this.decorations = buildDecorations(view);
      this.prevHead = view.state.selection.main.head;
    }
    update(update: ViewUpdate) {
      // Rebuild when hide-completed toggle changes
      const hideChanged = update.startState.field(hideCompletedField) !==
                          update.state.field(hideCompletedField);
      if (update.docChanged || update.viewportChanged || hideChanged) {
        this.prevHead = update.state.selection.main.head;
        this.decorations = buildDecorations(update.view);
      } else if (update.selectionSet) {
        // Rebuild on every cursor move so replace decorations (checkboxes,
        // headings, etc.) toggle correctly when cursor enters/leaves them.
        this.prevHead = update.state.selection.main.head;
        this.decorations = buildDecorations(update.view);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
  }
);

// ─── Toggle task hotkey ──────────────────────────────────────────────────────

function toggleTask(view: EditorView): boolean {
  const { state } = view;
  const changes: { from: number; to: number; insert: string }[] = [];
  let cursorOffset = 0;
  let becameChecked = false;

  for (const range of state.selection.ranges) {
    const line = state.doc.lineAt(range.head);
    const text = line.text;

    // Already a checked task: cycle back to unchecked
    // (won't-do is only set via checkbox click, not hotkey)
    if (/^\s*[-*+]\s\[x\]\s/i.test(text)) {
      const match = text.match(/^(\s*[-*+]\s)\[x\](\s)/i);
      if (match) {
        const start = line.from + match[1].length;
        changes.push({ from: start, to: start + 3, insert: '[ ]' });
      }
    }
    // Won't do task: cycle to unchecked
    else if (/^\s*[-*+]\s\[-\]\s/.test(text)) {
      const match = text.match(/^(\s*[-*+]\s)\[-\](\s)/);
      if (match) {
        const start = line.from + match[1].length;
        changes.push({ from: start, to: start + 3, insert: '[ ]' });
      }
    }
    // Waiting task: the thing you were blocked on landed — mark it done
    else if (/^\s*[-*+]\s\[\/\]\s/.test(text)) {
      const match = text.match(/^(\s*[-*+]\s)\[\/\](\s)/);
      if (match) {
        const start = line.from + match[1].length;
        changes.push({ from: start, to: start + 3, insert: '[x]' });
        becameChecked = true;
      }
    }
    // Unchecked task: cycle to checked
    else if (/^\s*[-*+]\s\[\s\]\s/.test(text)) {
      const match = text.match(/^(\s*[-*+]\s)\[ \](\s)/);
      if (match) {
        const start = line.from + match[1].length;
        changes.push({ from: start, to: start + 3, insert: '[x]' });
        becameChecked = true;
      }
    }
    // A list item without task: add checkbox
    else if (/^\s*[-*+]\s/.test(text)) {
      const match = text.match(/^(\s*[-*+]\s)/);
      if (match) {
        const insertAt = line.from + match[0].length;
        changes.push({ from: insertAt, to: insertAt, insert: '[ ] ' });
        cursorOffset = 4; // "[ ] " length
      }
    }
    // Plain line: make it a task
    else {
      const match = text.match(/^(\s*)/);
      const indent = match ? match[0].length : 0;
      changes.push({
        from: line.from + indent,
        to: line.from + indent,
        insert: '- [ ] ',
      });
      cursorOffset = 6; // "- [ ] " length
    }
  }

  if (changes.length > 0) {
    const head = state.selection.main.head;
    view.dispatch({
      changes,
      selection: { anchor: head + cursorOffset },
    });
    // Move to bottom of task block after checking off
    if (becameChecked) {
      const lineNum = view.state.doc.lineAt(view.state.selection.main.head).number;
      moveCompletedToBottom(view, lineNum);
    }
    return true;
  }
  return false;
}

// ─── Auto-continue lists on Enter ────────────────────────────────────────────

function continueList(view: EditorView): boolean {
  const { state } = view;
  const changes: { from: number; to: number; insert: string }[] = [];
  const sels: { anchor: number }[] = [];

  for (const range of state.selection.ranges) {
    const line = state.doc.lineAt(range.head);
    const text = line.text;

    // Match list prefixes: "- [ ] ", "- [x] ", "- [-] ", "- [/] ", "- [?] ", "- ", "* ", "+ ", "1. ", "2. " etc.
    const taskMatch = text.match(/^(\s*)([-*+])\s\[([ xX\-\/?!*=])\]\s(.*)$/);
    const bulletMatch = text.match(/^(\s*)([-*+])\s(.*)$/);
    const orderedMatch = text.match(/^(\s*)(\d+)\.\s(.*)$/);

    const match = taskMatch || bulletMatch || orderedMatch;
    if (!match) return false;

    const [fullMatch, indent, marker] = match;
    const content = match[match.length - 1];

    // Only continue list if cursor is after the prefix (not at the start of the line)
    const prefixLen = fullMatch.length - content.length;
    const cursorCol = range.head - line.from;
    if (cursorCol < prefixLen) return false;

    // If the current line is an empty list item, remove the prefix instead
    if (!content.trim()) {
      changes.push({ from: line.from, to: line.to, insert: '' });
      sels.push({ anchor: line.from });
      continue;
    }

    let prefix: string;
    if (taskMatch) {
      // Callouts (?, !, *, =) continue as the same type; to-do states
      // (unchecked, checked, won't-do) continue as a fresh unchecked task.
      const box = taskMatch[3];
      const next = '?!*='.includes(box) ? box : ' ';
      prefix = `${indent}${marker} [${next}] `;
    } else if (orderedMatch) {
      prefix = `${indent}${parseInt(marker) + 1}. `;
    } else {
      prefix = `${indent}${marker} `;
    }

    const insert = '\n' + prefix;
    changes.push({ from: range.head, to: range.head, insert });
    sels.push({ anchor: range.head + insert.length });
  }

  if (changes.length > 0) {
    view.dispatch({
      changes,
      selection: { anchor: sels[0].anchor },
    });
    return true;
  }
  return false;
}

// ─── Tab indent / Shift+Tab outdent for lists ────────────────────────────────

function indentList(view: EditorView): boolean {
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.head);
  if (/^\s*[-*+\d]/.test(line.text)) {
    const indent = '    ';
    view.dispatch({
      changes: { from: line.from, to: line.from, insert: indent },
      selection: { anchor: state.selection.main.head + indent.length },
    });
    return true;
  }
  return false;
}

function outdentList(view: EditorView): boolean {
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.head);
  const maxRemove = 4;
  const match = line.text.match(new RegExp(`^( {1,${maxRemove}})`));
  if (match && /^\s*[-*+\d]/.test(line.text)) {
    const removeLen = match[1].length;
    view.dispatch({
      changes: { from: line.from, to: line.from + removeLen, insert: '' },
      selection: { anchor: Math.max(line.from, state.selection.main.head - removeLen) },
    });
    return true;
  }
  return false;
}

// Exported for use in Editor.tsx's consolidated keymap
export { toggleTask, continueList, indentList, outdentList };

// ─── Snap cursor past checkbox prefix ────────────────────────────────────────

const snapCursorPastCheckbox = EditorState.transactionFilter.of((tr) => {
  // Only snap on cursor movement, not on edits
  if (!tr.selection || !tr.isUserEvent('select')) return tr;
  if (tr.docChanged) return tr;

  const doc = tr.newDoc;
  const oldDoc = tr.startState.doc;
  let modified = false;
  const ranges = tr.selection.ranges.map((range, i) => {
    if (!range.empty) return range;

    // Only snap when the cursor changed lines (up/down arrow, click, etc.)
    // Allow left/right arrow to enter prefix area to reveal raw markdown
    const oldRange = tr.startState.selection.ranges[i];
    if (oldRange) {
      const oldLine = oldDoc.lineAt(oldRange.head).number;
      const newLine = doc.lineAt(range.head).number;
      if (oldLine === newLine) return range; // Same line = left/right movement, don't snap
    }

    const line = doc.lineAt(range.head);
    const text = line.text;
    const match = text.match(/^(\s*)([-*+]\s\[[ xX\-\/]\]\s)/);
    if (match) {
      const indentLen = match[1].length;
      const prefixEnd = line.from + indentLen + match[2].length;
      // Only snap if the cursor landed inside the prefix area.
      // If it's already at/past prefixEnd (e.g. left-arrow wrap from the line
      // below landed at line.to), leave it there — that's standard behavior.
      if (range.head < prefixEnd) {
        modified = true;
        return EditorSelection.cursor(prefixEnd);
      }
    }
    return range;
  });

  if (!modified) return tr;
  return [tr, { selection: EditorSelection.create(ranges) }];
});

// ─── Collapse StateField (separate decoration source) ─────────────────────────
// Collapsible dividers (---^ and ===^) hide content between dividers.
// Uses a StateField (like CM6's built-in codeFolding) so decorations are
// provided through the EditorView.decorations facet, which integrates
// reliably with ViewPlugin decorations from the tree walk.

function buildCollapseDecoSet(state: EditorState): DecorationSet {
  const ranges = getActiveCollapsedRanges(state);
  if (ranges.length === 0) return Decoration.none;

  const collapseMode = useStore.getState().config.collapse_mode ?? 'dim';
  const cls = collapseMode === 'hide' ? 'md-collapsed-content-full' : 'md-collapsed-content';

  const doc = state.doc;
  const decorations: Range<Decoration>[] = [];

  for (const r of ranges) {
    // r.from = end of -^- line, r.to = start of next divider line
    const startPos = Math.min(r.from + 1, doc.length);
    if (startPos >= doc.length) continue;
    const firstLine = doc.lineAt(startPos);
    const lastLine = doc.lineAt(Math.min(r.to > 0 ? r.to - 1 : 0, doc.length));
    for (let ln = firstLine.number; ln <= lastLine.number; ln++) {
      decorations.push(
        Decoration.line({ class: cls }).range(doc.line(ln).from)
      );
    }
  }

  return Decoration.set(decorations, true);
}

const collapseField = StateField.define<DecorationSet>({
  create(state) {
    return buildCollapseDecoSet(state);
  },
  update(deco, tr) {
    if (tr.docChanged || tr.selection) {
      return buildCollapseDecoSet(tr.state);
    }
    return deco;
  },
  provide: f => EditorView.decorations.from(f),
});

// ─── Divider row click handler ───────────────────────────────────────────────
// Makes the entire divider line clickable (not just the small caret area).
const dividerClickHandler = EditorView.domEventHandlers({
  mousedown(event, view) {
    const target = event.target as HTMLElement;
    // If they clicked directly on the caret widget, let the widget's own handler fire
    if (target.closest('.md-collapse-caret')) return false;
    // Check if click landed on a rendered divider line
    const line = target.closest('.md-hr-rendered, .md-super-hr-rendered');
    if (!line) return false;
    // Prevent CM6 from placing cursor on the divider (which reveals raw text)
    event.preventDefault();
    // Find the CM6 position for this line element
    const pos = view.posAtDOM(line);
    const docLine = view.state.doc.lineAt(pos);
    const text = docLine.text.trim();
    let insert: string | null = null;
    if (/^-\^-$/.test(text)) { insert = '---'; }
    else if (/^-{3,}$/.test(text)) { insert = '-^-'; }
    else if (/^=\^=$/.test(text)) { insert = '==='; }
    else if (/^={3,}$/.test(text)) { insert = '=^='; }
    if (insert) {
      // Move cursor to the line before the divider so it's neither on the
      // divider (which would reveal raw text) nor inside the collapsed range.
      const cursorLine = docLine.number > 1
        ? view.state.doc.line(docLine.number - 1)
        : null;
      const anchor = cursorLine ? cursorLine.to : docLine.from;
      view.dispatch({
        changes: { from: docLine.from, to: docLine.to, insert },
        selection: { anchor },
      });
    }
    return true;
  },
});

// ─── Combined export ─────────────────────────────────────────────────────────

export const markdownLivePreview = [livePreviewPlugin, collapseField, hideCompletedField, snapCursorPastCheckbox, dividerClickHandler];
