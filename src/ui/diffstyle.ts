// Styles of the diff header and side labels. diff.html loads only styles.css, so they are added from here.
const CSS = `
.diff-view .diff-header { gap: 4px; }
.diff-view .diff-differences { margin-right: 6px; white-space: nowrap; }
.diff-view .diff-counter { white-space: nowrap; margin: 0 2px; }
.diff-lines .d-sides { position: sticky; top: 0; z-index: 2; background: var(--bg); border-bottom: 1px solid var(--border); font: 11px/1.6 Inter, system-ui, sans-serif; color: var(--muted-fg); }
.diff-lines.split .d-sides { grid-template-columns: var(--num-w) minmax(0, 1fr) var(--num-w) minmax(0, 1fr); }
.diff-lines.unified .d-sides { display: block; }
.diff-lines .d-sides .d-side { padding: 0 8px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.diff-lines .d-sides .d-num { background: transparent; }
`
export function ensureDiffStyles(): void {
  if (document.getElementById('diff-extra-style')) return
  const style = document.createElement('style')
  style.id = 'diff-extra-style'
  style.textContent = CSS
  document.head.append(style)
}
