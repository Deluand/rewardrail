---
name: RewardRail
description: Verifiable Merkle reward campaigns on Cardano — create, fund and claim in one calm panel.
colors:
  canvas: "#0E1014"
  surface-raised: "#16191F"
  surface-sunken: "#1C2028"
  surface-hover: "#232833"
  hairline: "#262B35"
  text-primary: "#F2F4F8"
  text-secondary: "#9AA3B2"
  text-tertiary: "#7E8899"
  cardano-blue: "#0033AD"
  action-blue: "#2659E8"
  action-blue-hover: "#3468F5"
  action-blue-tint: "#111D3D"
  action-blue-on-tint: "#7FA2FF"
  positive: "#3FCF8E"
  caution: "#F2B54A"
  critical: "#F2555A"
typography:
  display:
    fontFamily: "Inter, ui-sans-serif, system-ui, sans-serif"
    fontSize: "2.25rem"
    fontWeight: 500
    lineHeight: 1.1
    letterSpacing: "-0.02em"
    fontFeature: "'tnum' 1"
  headline:
    fontFamily: "Inter, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.5rem"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "-0.01em"
  title:
    fontFamily: "Inter, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 600
    lineHeight: 1.4
  body:
    fontFamily: "Inter, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.9375rem"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "Inter, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 500
    lineHeight: 1.3
  mono:
    fontFamily: "'JetBrains Mono', ui-monospace, SFMono-Regular, monospace"
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: 1.4
rounded:
  sm: "10px"
  md: "16px"
  lg: "20px"
  xl: "24px"
  pill: "999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
  2xl: "40px"
components:
  button-primary:
    backgroundColor: "{colors.action-blue}"
    textColor: "{colors.text-primary}"
    typography: "{typography.title}"
    rounded: "{rounded.lg}"
    padding: "16px 24px"
    height: "56px"
  button-primary-hover:
    backgroundColor: "{colors.action-blue-hover}"
  button-primary-disabled:
    backgroundColor: "{colors.surface-sunken}"
    textColor: "{colors.text-tertiary}"
  button-tinted:
    backgroundColor: "{colors.action-blue-tint}"
    textColor: "{colors.action-blue-on-tint}"
    typography: "{typography.title}"
    rounded: "{rounded.lg}"
    height: "56px"
  button-pill:
    backgroundColor: "{colors.action-blue}"
    textColor: "{colors.text-primary}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "8px 16px"
  chip:
    backgroundColor: "{colors.surface-raised}"
    textColor: "{colors.text-primary}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "6px 12px"
  panel:
    backgroundColor: "{colors.surface-sunken}"
    rounded: "{rounded.lg}"
    padding: "16px"
  panel-outlined:
    backgroundColor: "{colors.canvas}"
    rounded: "{rounded.lg}"
    padding: "16px"
  segment-active:
    backgroundColor: "{colors.surface-hover}"
    textColor: "{colors.text-primary}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "6px 12px"
  segment-idle:
    textColor: "{colors.text-secondary}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "6px 12px"
  input-amount:
    textColor: "{colors.text-primary}"
    typography: "{typography.display}"
---

# Design System: RewardRail

## Overview

**Creative North Star: "The Quiet Ledger"**

RewardRail is an Operate surface: a creator funds a campaign, a recipient claims a reward, and both need to trust what they see before they sign. The interface stays almost silent, a dark canvas holding one narrow column of soft panels, so that the numbers (amounts, bitmap state, deadlines) and the single next action are the only things asking for attention. The visual language borrows the conventions DeFi users already know from modern swap apps: a centred action card, stacked rounded panels, pill selectors, and one full-width call to action at the bottom. Familiarity is the point; nothing here should need explaining to someone who has used a DEX.

Colour is spent almost entirely on intent. Cardano blue marks what you can do next, green confirms what the chain has already accepted, amber warns before a signature, red reports a refusal. Everything else is greyscale. Depth comes from tonal steps between surfaces, not from shadows.

**Key Characteristics:**
- One centred column (≤ 480px) for every task flow; wider layouts only for lists.
- Soft, generous radii (16–24px) on panels; pills for selectors, chips and small actions.
- Large tabular numerals for amounts; monospace only for hashes, keys and addresses.
- A single primary action per view, full width, at the end of the flow.
- Flat, tonal depth; no drop shadows on resting UI.

## Colors

A near-black, slightly cool neutral scale with one saturated blue for action and three restrained status hues.

### Primary
- **Cardano Deep Blue** (#0033AD): brand moment only, such as the logo mark, the favicon, or a thin accent in the header. It is too dark to carry text or controls on the dark canvas, so it never does.
- **Action Blue** (#2659E8): the primary button, the connect-wallet pill, active focus rings and the selected state of key controls. White text on it passes WCAG AA (≈ 5.7:1).
- **Action Blue Hover** (#3468F5): hover and pressed state of Action Blue surfaces.
- **Action Blue Tint** (#111D3D) with **Action Blue on Tint** (#7FA2FF): the secondary, "not ready yet" form of the primary action (for example, "Connect wallet" before a wallet exists, or "Load distribution" before claiming). It is also the colour for inline links on dark (≈ 7.7:1 on canvas).

### Neutral
- **Canvas** (#0E1014): page background.
- **Surface Raised** (#16191F): chips, the header search, popovers.
- **Surface Sunken** (#1C2028): input panels and campaign cards, the "well" that holds content.
- **Surface Hover** (#232833): hover state for list rows and the active segment.
- **Hairline** (#262B35): 1px outlines on outlined panels and dividers in tables.
- **Text Primary** (#F2F4F8): amounts, headings, button labels.
- **Text Secondary** (#9AA3B2): field labels, metadata, inactive tabs.
- **Text Tertiary** (#7E8899): placeholders ("0"), disabled labels, fiat sub-values.

### Status
- **Positive** (#3FCF8E): confirmed on-chain states, such as "Claimed", "Confirmed in block", or a bit set in the bitmap.
- **Caution** (#F2B54A): pre-signature warnings, such as funding lower than the total promised, the deadline close, or a wallet on the wrong network.
- **Critical** (#F2555A): refusals and failures, such as a rejected transaction, an invalid proof, or a lost wallet connection.

### Named Rules
**The One Blue Rule.** Action Blue appears on at most one filled control per view. If two things look equally clickable, one of them is wrong.

**The Status Is Not Decoration Rule.** Green, amber and red are only ever tied to a real chain or validation state. They never appear as ornament, gradients or category colours.

## Typography

**Display / Body Font:** Inter (fallback: ui-sans-serif, system-ui)
**Mono Font:** JetBrains Mono (fallback: ui-monospace, SFMono-Regular)

**Character:** A neutral grotesk tuned for numbers. Tabular figures keep columns of tADA amounts aligned, and the mono face is reserved for strings that users compare character by character.

### Hierarchy
- **Display** (500, 2.25rem, 1.1, −0.02em, tabular): the amount being sent, funded or claimed. It appears once per panel.
- **Headline** (600, 1.5rem, 1.2): page or modal title ("Create campaign", "Claim reward").
- **Title** (600, 1rem, 1.4): button labels, card titles, section heads.
- **Body** (400, 0.9375rem, 1.5): explanatory copy, at most 60ch per line.
- **Label** (500, 0.8125rem, 1.3): panel captions ("You fund", "You receive"), tabs, chips, metadata.
- **Mono** (400, 0.8125rem, 1.4): tx hashes, policy IDs, Merkle roots and addresses, always truncated in the middle (`b0d6f3…7b36c27`) and copyable.

### Named Rules
**The Number Leads Rule.** In any panel the amount is the largest thing on screen. Labels sit above it, small and secondary, and never compete with it.

## Layout

- **Shell:** a slim top bar, 64px tall and flush with the canvas, with no fill or border. It holds the wordmark and primary nav on the left and network status and the wallet pill on the right.
- **Task column:** the create and claim flows live in a single centred column, max-width 480px, starting about 64px below the top bar. Panels inside it stack with a 4px gap so they read as one object.
- **List views:** live campaigns use a wider container (max-width 960px) of rows or cards in a single column. On a desktop width a row shows the amount, the status and the deadline at a glance.
- **Rhythm:** a 4px base. Use 16px inside panels, 8–12px between related controls, and 24–40px between unrelated groups.
- **Responsive:** below 640px the task column takes the full width minus 16px gutters, the top-bar nav collapses into a menu, and the primary button stays full width and reachable at the bottom of the flow.

## Elevation & Depth

The system is flat. Depth comes from three tonal steps (Canvas → Surface Raised → Surface Sunken), so a panel reads as a "well" cut into the page rather than a card floating above it. There are no resting shadows. The only lifted layers are transient ones (popovers, the token or recipient selector, toasts), and they use a single soft shadow.

### Shadow Vocabulary
- **Overlay** (`box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45)`): menus, modals and toasts only.

## Shapes

Every surface is softly rounded. Use 20px for task panels and campaign cards, 24px for modals, 16px for nested blocks inside a panel (for example, the Merkle-root readout), 10px for small inputs, and full pills for chips, segments, the wallet button and tags. Outlines, when used, are 1px Hairline. The swap-style direction button between two stacked panels is a 40px rounded square with a 4px Canvas-coloured ring, which visually "cuts" the seam between the panels.

## Components

- **Primary button:** full width, 56px tall, Action Blue, title type. It names the exact next step with its amount ("Claim 5 tADA", "Fund campaign · 10 tADA"). When the flow is not ready it becomes the tinted variant with the reason as its label ("Connect wallet", "Funding below total promised"). It is never silently disabled.
- **Input panel:** a Surface Sunken well with a Label caption at the top left, a Display amount input on the left, an asset chip on the right, and a Text Tertiary fiat or detail line below.
- **Segmented control:** pill segments on the canvas. The active segment gets a Surface Hover fill and primary text, idle segments get secondary text, and there is no underline. Use it for "Campaigns / Create" and "Instant / Vesting".
- **Chip:** a Surface Raised pill holding an asset icon and ticker, or a short status. Status chips swap the fill for a 12% tint of their status colour with the status colour as text.
- **Campaign card:** a Surface Sunken card with a 20px radius. The top row shows the remaining amount in Display type and a status chip. The middle shows a three-column metadata grid of Merkle root (mono), bitmap and deadline. The bottom carries the single relevant action: claim, load distribution, or close and reclaim.
- **Transaction state banner:** a full-width strip inside the task column that walks through four states with one icon and one line each: building, waiting for wallet signature, waiting for confirmation (with elapsed time) and confirmed (with a link to the explorer). Errors use Critical and always say what to do next.
- **Wallet pill:** in the top bar. When disconnected it is an Action Blue pill reading "Connect". When connected it is a Surface Raised pill showing the network dot, the truncated address and the balance.

## Do's and Don'ts

- **Do** show amounts with their unit and tabular figures (`5.00 tADA`), right-aligned in lists.
- **Do** make every chain-dependent state explicit. "Waiting for confirmation" is a state, not a spinner with no words.
- **Do** truncate hashes in the middle and pair each with copy and explorer actions.
- **Don't** use Cardano Deep Blue for text or controls on the dark canvas; use Action Blue or Action Blue on Tint.
- **Don't** add drop shadows to resting panels or cards; use the tonal steps.
- **Don't** place two filled blue buttons in one view.
- **Don't** use gradients, glows or glassmorphism as decoration.
- **Don't** reuse another protocol's logo, wordmark, brand font or signature colour. RewardRail borrows familiar interaction patterns, not identity.
