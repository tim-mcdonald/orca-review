// The review tab's styles, from Orca's theme variables so it follows the active theme.
const tint = (color: string, pct: number): string => `color-mix(in srgb, ${color} ${pct}%, transparent)`
const RED = '#e5484d'
const AMBER = '#d9822b'
const GREEN = '#2ea043'

export const CSS = `
body { margin: 0; background: var(--orca-background); color: var(--orca-foreground); font: 13px/1.5 var(--orca-font-sans, system-ui); }
main { max-width: 1100px; margin: 0 auto; padding: 16px 20px 64px; }
h1 { font-size: 16px; margin: 0; display: inline; }
h2 { font-size: 13px; margin: 24px 0 8px; text-transform: uppercase; letter-spacing: .04em; color: var(--orca-muted-foreground); }
p { margin: 4px 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.muted { color: var(--orca-muted-foreground); }
.top { position: sticky; top: 0; z-index: 1; background: var(--orca-background); padding: 8px 0; border-bottom: 1px solid var(--orca-border); }
.actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 8px; }
.tabs { margin-left: auto; display: flex; }
button { font: inherit; color: var(--orca-secondary-foreground); background: var(--orca-secondary); border: 1px solid var(--orca-border); border-radius: var(--orca-radius, 6px); padding: 3px 10px; cursor: pointer; }
button:hover { background: var(--orca-accent); color: var(--orca-accent-foreground); }
button:focus-visible, input:focus-visible, summary:focus-visible { outline: 2px solid var(--orca-ring); outline-offset: 1px; }
button.primary { background: var(--orca-primary); color: var(--orca-primary-foreground); border-color: transparent; }
button.quiet { background: transparent; border-color: transparent; color: var(--orca-muted-foreground); }
button.link { background: transparent; border: 0; padding: 0; color: var(--orca-foreground); text-decoration: underline; font-family: var(--orca-font-mono, monospace); font-size: 12px; text-align: left; }
button.tab { border-radius: 0; }
button.tab.on { background: var(--orca-accent); color: var(--orca-accent-foreground); }
input { font: inherit; color: var(--orca-foreground); background: var(--orca-background); border: 1px solid var(--orca-input); border-radius: var(--orca-radius, 6px); padding: 3px 8px; min-width: 260px; }
.ask { display: inline-flex; gap: 6px; }
.pill { margin-left: 10px; padding: 1px 8px; border-radius: 999px; font-size: 12px; background: var(--orca-muted); }
.pill.error { background: ${tint(RED, 25)}; }
.notice { padding: 8px 10px; border-radius: var(--orca-radius, 6px); background: ${tint(RED, 15)}; border: 1px solid ${tint(RED, 40)}; }
.fold { border: 1px solid var(--orca-border); border-radius: var(--orca-radius, 6px); margin: 8px 0; background: var(--orca-card); }
.fold > summary { cursor: pointer; padding: 6px 10px; display: flex; gap: 8px; align-items: baseline; }
.fold > :not(summary) { margin-left: 10px; margin-right: 10px; }
.step { display: inline-block; min-width: 20px; text-align: center; border-radius: 999px; background: var(--orca-muted); font-size: 12px; }
.explain { margin: 4px 10px 10px; }
.finding { border-left: 3px solid var(--orca-border); padding: 6px 10px; margin: 8px 10px; background: var(--orca-background); border-radius: 0 var(--orca-radius, 6px) var(--orca-radius, 6px) 0; font-family: var(--orca-font-sans, system-ui); }
.finding.bug { border-left-color: ${RED}; }
.finding.warning { border-left-color: ${AMBER}; }
.finding.fixed, .finding.dismissed { opacity: .7; }
.finding header { display: flex; gap: 8px; align-items: baseline; }
.finding footer { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 6px; }
.sev { font-size: 11px; text-transform: uppercase; padding: 0 6px; border-radius: 4px; background: var(--orca-muted); }
.sev.bug { background: ${tint(RED, 30)}; }
.sev.warning { background: ${tint(AMBER, 30)}; }
.hunk { margin: 8px 10px 12px; border: 1px solid var(--orca-border); border-radius: var(--orca-radius, 6px); overflow: hidden; font: 12px/1.45 var(--orca-font-mono, monospace); }
.hunk-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 4px 8px; background: var(--orca-muted); font-family: var(--orca-font-sans, system-ui); }
.row { display: grid; grid-template-columns: 6ch 6ch 1fr; }
.row.add { background: ${tint(GREEN, 16)}; }
.row.del { background: ${tint(RED, 16)}; }
.no { text-align: right; padding-right: 1ch; color: var(--orca-muted-foreground); user-select: none; }
.code { white-space: pre-wrap; overflow-wrap: anywhere; }
`
