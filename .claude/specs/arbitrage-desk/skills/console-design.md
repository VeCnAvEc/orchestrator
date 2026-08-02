# console-design — a professional instrument, not a landing page

The person using this is watching money move and deciding whether to intervene. The
interface exists to make that judgement fast and correct. Dense, quiet, precise. If a screen
looks impressive in a screenshot and is hard to read at 3am, it is wrong.

## Foundations

**Themes.** Dark-first, with a light theme that is a genuine second design and not an
inversion. Both ship. Both are contrast-checked. The choice is remembered. Define semantic
tokens (`surface`, `surface-raised`, `border`, `text`, `text-muted`, `positive`, `negative`,
`pending`, `refused`) and reference tokens everywhere — a raw hex in a component is a bug.

**Colour is information.** A neutral slate ramp carries the entire interface. Saturated
colour is reserved for meaning: profit, loss, pending, refused, killed. Never colour a
heading, never colour a border for decoration. Because profit/loss is load-bearing and
red/green is the most common colour-blindness axis, **never let hue carry it alone** —
always pair with a sign, an arrow, or position.

**Numbers.** Tabular monospace, right-aligned, fixed decimal count per column, so digits
align down the column and a change of magnitude reads as a change of width. A number must
never reflow the layout when it updates. Group thousands. Show the sign for anything that
can be negative.

**Type.** One family for prose, one mono family for numbers and identifiers. Four sizes,
no more. 12px is the floor for anything read under stress.

**Density.** A table row is 28–32px. A dashboard shows ~100 rows without scrolling at
1440px. Padding is a budget. Whitespace is used to group, not to impress.

**Spacing.** A 4px scale. Nothing off-grid.

## Behaviour

**Keyboard first.** A command palette (`⌘K` / `Ctrl+K`) reaches every destination and every
action. `j`/`k` move through the feed, `Enter` opens, `Esc` closes, `?` lists bindings.
Every interactive element has a visible focus ring in **both** themes. Tab order follows
reading order. No keyboard trap, ever.

**Live data must not make the page jump.** New rows enter at a stable anchor. Updated values
flash briefly (120ms) rather than animating position. Nothing reorders under the cursor. If
a sort would move the row the user is hovering, defer it.

**Motion.** 120–200ms, easing out, only to show causality — where a thing came from, what it
became. Under `prefers-reduced-motion` it disappears entirely rather than shrinking.

**Staleness is visible.** When the websocket drops, the data is marked as no longer live,
prominently. On this screen, stale data that looks live is a financial hazard.

## Every state is designed

- **Loading** — skeletons matching the real layout at the real dimensions. Never a spinner
  over a whole page. Never a layout that shifts when data lands.
- **Empty** — say what this screen will show and give the one action that starts it. An
  empty state is an onboarding surface, not an apology.
- **Error** — what failed, what it means, what to do. Never a bare status code.
- **Partial** — some venues configured and some not is the *normal* state here; design it
  deliberately rather than treating it as an error.

## Destructive actions

Withdraw, kill switch, delete a bot, cancel a subscription: the confirmation states the
consequence in specific terms ("this stops 4 running bots and leaves 2 open positions
unmanaged"), never a generic "Are you sure?". The confirming action is labelled with the
verb, not "OK".

## The component set — define once, reuse everywhere

Data table (sticky header, sortable columns, virtualized rows, per-column alignment);
stat tile; the cost waterfall (gross spread down to net, one bar per cost line); sparkline;
depth chart; P&L chart with a zero baseline always in view; status pill; venue and chain
badges; command palette; toast stack; form kit (label, control, hint, error) used by every
form in the product.

A second implementation of any of these is a defect. So is a one-off colour.

## Charts

Follow the same rules as the tables: no decorative gradients, no 3D, no pie charts. Axes
labelled with units. A zero baseline is always visible on anything that can go negative.
Series colours come from the token set and stay stable across screens — the same venue is
the same colour everywhere.

## Responsive

A desktop instrument: excellent at 1440px and above. Usable down to 768px by collapsing to
one column and swapping tables for cards — **not** by shrinking the tables. The page never
scrolls horizontally; a wide table scrolls inside its own container.

## Accessibility is part of done

Keyboard reachable, focus visible, contrast ≥ 4.5:1 for text in both themes, live regions
announcing status changes, form controls with real labels, and no meaning carried by colour
alone. This is acceptance criteria, not polish.
