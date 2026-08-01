---
name: design
description: Visual design system rules — tokens, hierarchy, states, motion, accessibility.
---

# Skill: Design

The difference between an app that works and one that looks designed is **consistency
under a system**, not talent applied per screen. Build the system, then apply it.

## Tokens first

Every visual value comes from a named token, defined once:

- **Colour** — a neutral ramp (background, surface, border, muted text, text) plus ONE
  accent and the semantic set (success / warning / danger / info). Do not introduce a
  second accent because a screen "needed" one.
- **Type** — one family (plus a mono for numbers/code), a scale of ~5 sizes with matching
  line heights, and two weights. Numbers that line up in tables are tabular figures.
- **Spacing** — a single 4px-based rhythm. Gaps come from the scale; no `margin: 13px`.
- **Radius / elevation / motion** — small fixed sets (e.g. 2 radii, 3 shadows, 2 durations).

Tokens live in the framework's own mechanism (CSS custom properties, Tailwind theme
config). A component that hardcodes `#1f2937` is a bug in the system.

## Hierarchy

- One primary action per view, visually unambiguous; everything else is secondary or
  tertiary. Three "primary" buttons means none.
- Establish scale before decoration: size, weight and spacing carry hierarchy better than
  colour, and survive a colourblind user and a greyscale print.
- Align to a grid and keep the alignment honest — optical alignment beats mathematical
  when they disagree.
- Whitespace is the cheapest quality signal there is. Density is a decision, not a default.

## Every state, every time

A component is not done until it handles: default, hover, focus-visible, active,
disabled, loading, empty, error, and overflow (long text, many items, tiny screen).
Empty states say what to do next; error states say what happened and what to try.

## Motion

Motion explains change: what appeared, what moved, what is loading. 150–250ms, one easing
for entrances and one for exits, nothing that blocks input. Honour
`prefers-reduced-motion: reduce` by dropping to an opacity change or nothing at all.

## Accessibility (not optional)

- Text contrast ≥ 4.5:1 (≥ 3:1 for large text and meaningful icons).
- Focus is always visible, and never removed without a replacement of at least equal clarity.
- Semantic HTML: buttons are buttons, links navigate, headings nest in order, form
  controls have labels. ARIA only when the semantics genuinely do not exist.
- Colour is never the only carrier of meaning — pair it with text, icon or shape.
- Interactive targets ≥ 40px on touch.

## Working inside an existing app

- Read the components already there and extend their conventions. A design that only
  applies to the screen you touched has made the product *less* coherent.
- Change appearance, not contracts: same props, same states, same behaviour.
- Prefer removing variants to adding them. A system gets better by getting smaller.
