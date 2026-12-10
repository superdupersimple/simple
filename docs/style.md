# Simple — public site design system

> Clean and simple. Black is the primary design color; white is the flexible
> counterpart. Green is reserved for the `$` brand mark — never a page wash.
> Chrome influenced by [nx-wallet.com](https://nx-wallet.com/); the living feature
> cards by [aryap.me/lab](https://www.aryap.me/lab/living-feature-cards).

Source of truth for this file: `docs/style.md`. Live catalog: `/style`.
Shared stylesheet: [`workers/site/public/site.css`](../workers/site/public/site.css).
Card motion: [`workers/site/public/living-cards.js`](../workers/site/public/living-cards.js).

## Color

| Token | Value | Use |
|-------|-------|-----|
| `--bg` | `#000000` | Page background, ink cards |
| `--surface` | `#0a0a0a` | Code blocks, panels |
| `--surface-2` | `#111111` | Inline code, chips |
| `--border` | `rgba(255,255,255,0.08)` | Hairlines |
| `--text` | `#ededed` | Primary text, CTAs |
| `--text-2` | `#8a8a8a` | Lede, secondary |
| `--text-3` | `#555555` | Notes, nav, fine print |
| `--icon` | `#22c55e` | The `$` mark only |

Marketing pages are monochrome. The single green accent is the `$` mark
(`.mark` / `.mark-lg`) and the green `$` tile in product UI (phone mock, auth,
claim). Do not theme sections, buttons, or links green.

## Type

- Hero title (`.hero-title`) — `clamp(34px, 6vw, 52px)` / 600 / `-0.04em`.
- Feature / card title (`.feat-title` / `.lfc-title`) — 24px / 600 / `-0.03em`.
- Lede (`.lede`) — 17px, `--text-2`, line-height 1.6.
- Subhead (`.sec h3` / `.page-inner h3`) — 15px / 600, `--text`.
- Body (`.sec p` / `.page-inner p`) — 15px, `--text-2`, line-height 1.65.
- Note (`.note`) — 13px, `--text-3`. Alpha disclaimers and fine print.
- Section label (`.lbl` / `.sec h2`) — 12px uppercase, `0.08em`, `--text-3`.
- `code` / `--mono` — 12.5px inline, 13px in blocks. Addresses and specs.

Section type rules (`.sec h3` / `.sec p`) and the `.page-inner` base rules both use
`:not([class])`, so component classes (`.feat-title`, `.note`, …) always win over them.

## Chrome

- `.hd` — sticky, blurred, hairline bottom. Brand `simple` + muted `/ page` crumb, `$` mark at left.
- `.ft` — hairline top, muted links, `$` brand at left.
- `.page` / `.sec` — `--inset` gutters, `--content` (980px) or `--prose` (640px) width.

## Components

- `.spec-grid` / `.spec-cell` — hairline data grid (3-up, 2-up on mobile).
- `.rows` / `.row` — numbered install/step rows (`01`, bold lead, muted copy, right link).
- `.lfc` / `.lfc-card` — living feature triptych (below).
- `pre`, `.copybox`, `.prompt` — mono surfaces; copybox is click-to-copy.
- `.btn` (light, primary) and `.btn-ghost` (outline). Light-on-dark CTAs.
- `table` + `.method`/`.get`/`.post` — API endpoint tables.
- `.phone` — product UI mock: white surface, black primary button, green `$`.

## Ambient signal field (the site-wide motif)

One flowing-line `<canvas>` lives behind **every** page. It is fixed to the
viewport, quiet (line alpha ~0.03–0.09), and shows through the translucent
header and transparent sections so the whole site breathes the same language —
the nx move. This is the primary expression of the brand's motion, not a boxed
component.

```html
<body>
  <canvas class="ambient" data-variant="ambient" aria-hidden="true"></canvas>
  ...
  <script src="/living-cards.js" defer></script>
</body>
```

- `.ambient` is `position: fixed; inset: 0; z-index: 0`. Content containers
  (`.hero`, `.sec`, `.page`, `.ft`) sit at `z-index: 1`; opaque blocks like
  `.spec-grid` cells punch through for legibility.
- Honors `prefers-reduced-motion` (one static frame) and pauses when the tab is
  hidden. No 3D/heavy deps — Canvas 2D polylines only.

Homepage value props are **borderless** (`.feat` / `.feat-item`) and simply sit
over the ambient field — no card chrome.

## Living feature cards (catalog only)

The `/style` catalog still shows the flowing lines boxed into three tall cards
to document the variants. All three speak **one visual language — flowing signal
lines** (card 01 is the reference: simple, gorgeous, fast); the variants are
tunings of the same idea, never a different gimmick per card. `stream` carries
one brighter, faster thread.

| # | Card | Finish | Canvas `data-variant` | Narrative |
|---|------|--------|-----------------------|-----------|
| 01 | No fees | `--paper` | `calm` | Strip the crypto noise — dollars move, gas disappears. |
| 02 | Just dollars | `--slate` | `weave` | One balance. One wallet. Nothing to explain. |
| 03 | Built for agents | `--ink` | `stream` | Humans and agents share the same simple surface. |

Motion is Canvas 2D, pauses off-screen, and renders a single static frame under
`prefers-reduced-motion: reduce`. No 3D/heavy deps.

Markup:

```html
<section class="lfc">
  <article class="lfc-card lfc-card--paper">
    <canvas data-variant="calm"></canvas>
    <div class="lfc-veil"></div>
    <header class="lfc-header">
      <div class="lfc-index">01</div>
      <h2 class="lfc-title">No<br>fees</h2>
      <p class="lfc-copy">Dollars move. Gas disappears. Nothing to top up.</p>
    </header>
  </article>
  <!-- 02 --slate weave · 03 --ink stream -->
</section>
<script src="/living-cards.js" defer></script>
```
