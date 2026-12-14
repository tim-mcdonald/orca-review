// The review tab's styles. Colours come from Orca's theme variables, so the tab follows the
// active theme with no script; only green and amber have no variable.
const mix = (color: string, pct: number, into = 'transparent'): string =>
  `color-mix(in srgb, ${color} ${pct}%, ${into})`
const FG = 'var(--orca-foreground)'
const MUTED = 'var(--orca-muted-foreground)'
const BORDER = 'var(--orca-border)'
const RED = 'var(--orca-destructive, #e5484d)'
const AMBER = '#d98a1c'
const GREEN = '#2ea043'
const RADIUS = 'var(--orca-radius, 8px)'

export const CSS = `
body { margin: 0; background: var(--orca-background); color: ${FG}; font: 13px/1.55 var(--orca-font-sans, system-ui); -webkit-font-smoothing: antialiased; }
main { max-width: 920px; margin: 0 auto; padding: 0 24px 72px; }
h1 { font-size: 15px; font-weight: 600; margin: 0; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; overflow-wrap: anywhere; }
h1 .base { color: ${MUTED}; font-weight: 500; }
h2 { font-size: 13px; font-weight: 600; margin: 28px 0 10px; display: flex; align-items: center; gap: 8px; }
p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.muted { color: ${MUTED}; }
code { font: .92em var(--code-font, var(--orca-font-mono, ui-monospace, monospace)); padding: 1px 4px; border-radius: 4px; background: ${mix(FG, 9)}; }
.icon { width: 15px; height: 15px; flex: none; }

.top { position: sticky; top: 0; z-index: 2; background: var(--orca-background); padding: 16px 0 12px; border-bottom: 1px solid ${BORDER}; }
.top-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; margin-top: 8px; color: ${MUTED}; font-size: 12px; }
.meta > span + span { padding-left: 10px; border-left: 1px solid ${BORDER}; }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 12px; }
.adds { color: ${mix(GREEN, 75, FG)}; }
.dels { color: ${mix(RED, 75, FG)}; margin-left: 6px; }

button { font: 500 12px/1 var(--orca-font-sans, system-ui); height: 28px; padding: 0 10px; display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; cursor: pointer; color: ${FG}; background: transparent; border: 1px solid transparent; border-radius: calc(${RADIUS} - 2px); }
button:focus-visible, input:focus-visible, textarea:focus-visible, summary:focus-visible { outline: 2px solid var(--orca-ring); outline-offset: 1px; }
button:disabled { opacity: .6; cursor: default; }
button.outline { border-color: var(--orca-input); }
button.outline:hover:not(:disabled), button.ghost:hover:not(:disabled) { background: var(--orca-accent); color: var(--orca-accent-foreground); }
button.primary { background: var(--orca-primary); color: var(--orca-primary-foreground); }
button.primary:hover:not(:disabled) { opacity: .9; }
button.ghost { color: ${MUTED}; }
button.link { height: auto; padding: 0; border: 0; border-radius: 2px; font: 12px/1.5 var(--code-font, var(--orca-font-mono, ui-monospace, monospace)); color: ${MUTED}; white-space: normal; overflow-wrap: anywhere; text-align: left; }
button.link:hover { color: ${FG}; text-decoration: underline; }
.seg { display: inline-flex; flex: none; padding: 2px; border-radius: ${RADIUS}; background: var(--orca-muted); }
.seg button { height: 24px; color: ${MUTED}; }
.seg button[aria-pressed="true"] { background: var(--orca-background); color: ${FG}; box-shadow: 0 1px 2px rgb(0 0 0 / .2); }
input { font: inherit; height: 28px; box-sizing: border-box; padding: 0 10px; min-width: min(320px, 60vw); color: ${FG}; background: transparent; border: 1px solid var(--orca-input); border-radius: calc(${RADIUS} - 2px); }
.ask { display: inline-flex; gap: 6px; flex-wrap: wrap; }
input[type="checkbox"] { min-width: 0; height: auto; padding: 0; margin: 0; accent-color: var(--orca-primary); }
textarea { font: inherit; width: 100%; min-height: 72px; box-sizing: border-box; padding: 8px 10px; resize: vertical; color: ${FG}; background: transparent; border: 1px solid var(--orca-input); border-radius: calc(${RADIUS} - 2px); }

.pr { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; margin-top: 10px; }
button.link.plain { font: 500 13px/1.5 var(--orca-font-sans, system-ui); color: ${FG}; }
.form { display: grid; gap: 10px; margin-top: 12px; padding: 12px; border: 1px solid ${BORDER}; border-radius: calc(${RADIUS} + 2px); background: var(--orca-card); }
.form .seg { justify-self: start; }
.form-end { display: flex; align-items: center; gap: 6px; }
.choice { display: flex; align-items: flex-start; gap: 8px; cursor: pointer; }
.choice input[type="checkbox"] { margin-top: 3px; }
.choice-main { display: grid; gap: 3px; min-width: 0; }
.choice .title { min-width: 0; margin-right: 5px; overflow-wrap: anywhere; }
.choice-detail { color: ${MUTED}; font-size: 12px; overflow-wrap: anywhere; white-space: pre-wrap; }

.pill { display: inline-flex; align-items: center; gap: 6px; height: 22px; padding: 0 8px; border: 1px solid ${BORDER}; border-radius: 999px; font-size: 12px; font-weight: 500; color: ${FG}; }
.dot { width: 6px; height: 6px; border-radius: 50%; background: ${MUTED}; }
.pill.warning .dot { background: ${AMBER}; }
.pill.success .dot { background: ${GREEN}; }
.pill.danger .dot { background: ${RED}; }
.chip { padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 500; background: var(--orca-muted); color: ${MUTED}; }
.chip.bug { background: ${mix(RED, 18)}; color: ${mix(RED, 70, FG)}; }
.chip.warning { background: ${mix(AMBER, 18)}; color: ${mix(AMBER, 70, FG)}; }
.chip.fixed { background: ${mix(GREEN, 18)}; color: ${mix(GREEN, 70, FG)}; }

.spin { width: 12px; height: 12px; box-sizing: border-box; flex: none; border-radius: 50%; border: 2px solid ${mix('currentColor', 25)}; border-top-color: currentColor; animation: spin .8s linear infinite; }
.activity { position: relative; overflow: hidden; display: flex; align-items: center; gap: 10px; margin-top: 12px; padding: 10px 12px; border: 1px solid ${BORDER}; border-radius: calc(${RADIUS} + 2px); background: var(--orca-card); }
.activity .text { flex: 1; min-width: 0; }
.activity strong { font-weight: 600; margin-right: 8px; }
.activity .elapsed { font-size: 12px; font-variant-numeric: tabular-nums; }
.activity::after { content: ''; position: absolute; left: 0; bottom: 0; height: 2px; width: 30%; background: var(--orca-primary); opacity: .7; animation: slide 1.6s ease-in-out infinite; }
.skeleton { height: 10px; margin: 10px 0; border-radius: 4px; background: var(--orca-muted); animation: pulse 1.4s ease-in-out infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
@keyframes slide { from { transform: translateX(-100%); } to { transform: translateX(334%); } }
@keyframes pulse { 50% { opacity: .45; } }
@media (prefers-reduced-motion: reduce) {
  .spin, .skeleton, .activity::after { animation: none; }
  .activity::after { width: 100%; opacity: .35; }
}

.notice { display: flex; gap: 8px; align-items: flex-start; margin-top: 12px; padding: 10px 12px; border-radius: calc(${RADIUS} + 2px); border: 1px solid ${mix(RED, 40)}; background: ${mix(RED, 10)}; }
.notice .icon { margin-top: 2px; color: ${mix(RED, 75, FG)}; }
.notice.good { border-color: ${mix(GREEN, 40)}; background: ${mix(GREEN, 10)}; }
.notice.good .icon { color: ${GREEN}; }
.notice.news { align-items: center; border-color: ${BORDER}; background: var(--orca-card); }
.notice.news .icon { margin-top: 0; color: ${MUTED}; }
.notice.news button { margin-left: auto; }
.clear { display: flex; align-items: center; gap: 8px; color: ${MUTED}; }
.clear .icon { color: ${GREEN}; }

.decision-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
.risk { padding: 12px; border: 1px solid ${BORDER}; border-radius: calc(${RADIUS} + 2px); background: var(--orca-card); }
.risk .label, .proof-plan .label { display: block; margin-bottom: 4px; font-size: 11px; font-weight: 500; text-transform: uppercase; letter-spacing: .04em; color: ${MUTED}; }
.risk strong { display: block; margin-bottom: 4px; font-size: 15px; text-transform: capitalize; }
.risk.low strong { color: ${GREEN}; }
.risk.medium strong { color: ${AMBER}; }
.risk.high strong, .risk.critical strong { color: ${RED}; }
.risk p { font-size: 12px; color: ${mix(FG, 82, MUTED)}; }
.verify { display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px; border: 1px solid ${BORDER}; border-radius: calc(${RADIUS} + 2px); background: var(--orca-card); }
.verify > .icon, .verify > .spin { margin-top: 3px; }
.verify.passed > .icon { color: ${GREEN}; }
.verify.warning > .icon { color: ${AMBER}; }
.verify.failed > .icon, .verify.error > .icon { color: ${RED}; }
.verify-main { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; min-width: 0; }
.verify-main strong { font-weight: 600; }
.verify-main code { overflow-wrap: anywhere; }
.verify-main .muted { width: 100%; font-size: 12px; }
.verify-output { margin-top: 6px; }
.output { max-height: 260px; overflow: auto; margin: 8px 0 0; padding: 10px 12px; border-radius: ${RADIUS}; background: var(--orca-background); color: ${mix(FG, 88, MUTED)}; font: 11px/1.5 var(--code-font, var(--orca-font-mono, ui-monospace, monospace)); white-space: pre-wrap; overflow-wrap: anywhere; }
.proof-plan { margin-top: 10px; padding: 10px 12px; border: 1px solid ${BORDER}; border-radius: calc(${RADIUS} + 2px); background: var(--orca-card); }
.proof-step { display: grid; gap: 3px; padding: 8px 0; border-top: 1px solid ${BORDER}; }
.proof-step:first-of-type { border-top: 0; }
.proof-step code { justify-self: start; }
.proof-step p, .proof-note { font-size: 12px; color: ${MUTED}; }
.proof-note { margin: 0 0 6px; }
.proof-body { padding-top: 8px; }

summary { list-style: none; cursor: pointer; display: flex; align-items: center; gap: 8px; border-radius: calc(${RADIUS} - 2px); }
summary::-webkit-details-marker { display: none; }
.chev { color: ${MUTED}; transition: transform .15s; }
details[open] > summary .chev { transform: rotate(90deg); }
.bucket { margin: 12px 0; }
.bucket > summary { font-size: 12px; font-weight: 500; color: ${MUTED}; }
.group { margin: 10px 0; border: 1px solid ${BORDER}; border-radius: calc(${RADIUS} + 2px); background: var(--orca-card); }
.group > summary { padding: 10px 12px; }
.group > :not(summary) { margin-left: 12px; margin-right: 12px; }
.group > :last-child:not(summary) { margin-bottom: 12px; }
.group .title { font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
.group .path { font: 12px/1.5 var(--code-font, var(--orca-font-mono, ui-monospace, monospace)); }
.group .count { margin-left: auto; flex: none; font-size: 12px; color: ${MUTED}; display: flex; gap: 8px; }
.group .count .dels { margin-left: 0; }
.step { width: 20px; height: 20px; flex: none; display: inline-grid; place-items: center; border-radius: 50%; background: var(--orca-muted); font-size: 11px; font-weight: 600; }
.group > .explain { margin: 0 12px 12px 63px; color: ${mix(FG, 80, MUTED)}; }

.finding { margin: 8px 0; padding: 12px 14px; border: 1px solid ${BORDER}; border-radius: calc(${RADIUS} + 2px); background: var(--orca-card); font: 13px/1.55 var(--orca-font-sans, system-ui); }
.finding > header { display: flex; align-items: flex-start; gap: 9px; }
.finding > header .icon { margin-top: 3px; color: ${MUTED}; }
.finding.bug > header .icon { color: ${mix(RED, 80, FG)}; }
.finding.warning > header .icon { color: ${AMBER}; }
.finding.said > header .icon { color: ${MUTED}; }
.finding.fixed > header .icon { color: ${GREEN}; }
.finding .title { flex: 1; font-weight: 600; min-width: 0; }
.finding .id { font-size: 11px; color: ${MUTED}; font-variant-numeric: tabular-nums; }
.finding > :not(header) { margin-left: 24px; }
.finding .place { display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; font-size: 12px; color: ${MUTED}; }
.finding > p { margin-top: 6px; }
.finding .box { margin-top: 8px; padding: 8px 10px; border-radius: calc(${RADIUS} - 2px); background: var(--orca-muted); }
.finding .label { display: block; margin-bottom: 2px; font-size: 11px; font-weight: 500; color: ${MUTED}; }
.finding > footer { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 10px; }
.finding .working { display: inline-flex; align-items: center; gap: 8px; margin-right: 6px; font-size: 12px; color: ${MUTED}; }
.finding.fixed, .finding.dismissed { background: transparent; }
.finding.fixed .title, .finding.dismissed .title { font-weight: 500; }

.diff { margin: 10px 0; border: 1px solid ${BORDER}; border-radius: ${RADIUS}; overflow: hidden; background: var(--orca-background); }
.diff-head { display: flex; align-items: center; gap: 8px; min-height: 28px; padding: 3px 4px 3px 12px; border-bottom: 1px solid ${BORDER}; background: var(--orca-card); color: ${MUTED}; font-size: 12px; }
.diff-head .ask, .diff-head > button:last-child { margin-left: auto; }
.rows { padding: 4px 0; font: var(--code-size, 12px)/1.6 var(--code-font, var(--orca-font-mono, ui-monospace, monospace)); }
.row { display: grid; grid-template-columns: 6ch 3ch 1fr; }
.row.add { background: ${mix(GREEN, 15)}; }
.row.del { background: ${mix(RED, 15)}; }
.no { text-align: right; color: ${mix(MUTED, 70)}; user-select: none; }
button.no { display: block; width: 100%; height: auto; padding: 0; border: 0; border-radius: 0; font: inherit; cursor: pointer; }
.row:hover button.no, button.no:focus-visible { color: ${FG}; text-decoration: underline; }
.line-box { margin: 6px 12px 6px 9ch; font: 13px/1.55 var(--orca-font-sans, system-ui); }
.sign { text-align: center; user-select: none; color: ${MUTED}; }
.row.add .sign { color: ${mix(GREEN, 80, FG)}; }
.row.del .sign { color: ${mix(RED, 80, FG)}; }
.code { font-variant-ligatures: var(--code-ligatures, none); white-space: pre-wrap; overflow-wrap: anywhere; padding-right: 12px; tab-size: 2; }
.rows > .finding { margin: 8px 12px 8px 9ch; background: var(--orca-popover, var(--orca-card)); }
`
