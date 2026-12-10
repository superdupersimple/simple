# Simple — public site design system

> Clean and simple. Black is the primary design color; white is the flexible
> counterpart. Green is reserved for the `$` brand mark — never a page wash.
> Chrome influenced by [nx-wallet.com](https://nx-wallet.com/). Static, quiet,
> monochrome — no background motion.

Source of truth for this file: `docs/style.md`. Live catalog: `/style`.
Shared stylesheet: [`workers/site/public/site.css`](../workers/site/public/site.css).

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
- `.feat` / `.feat-item` — borderless value-prop trio (`01` index, 24px title, muted copy).
- `pre`, `.copybox`, `.prompt` — mono surfaces; copybox is click-to-copy.
- `.btn` (light, primary) and `.btn-ghost` (outline). Light-on-dark CTAs.
- `table` + `.method`/`.get`/`.post` — API endpoint tables.
- `.phone` — product UI mock: white surface, black primary button, green `$`.

## Feature trio

The homepage value props are a **borderless, static** three-up — no card chrome,
no motion. Index (`01`), a 24px title, one muted line of copy.

| # | Title | Copy |
|---|-------|------|
| 01 | No fees | Dollars move. Gas disappears. Nothing to top up, ever. |
| 02 | Just dollars | One balance. One wallet. Nothing to explain. |
| 03 | Built for agents | Humans and agents share the same simple surface. |

```html
<section class="feat">
  <div class="feat-item">
    <div class="feat-idx">01</div>
    <h3 class="feat-title">No fees</h3>
    <p class="feat-copy">Dollars move. Gas disappears. Nothing to top up, ever.</p>
  </div>
  <!-- 02 · 03 -->
</section>
```

The site is static and quiet — no background animation.
