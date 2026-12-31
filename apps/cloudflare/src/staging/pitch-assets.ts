// The pitch deck served by payg-staging: /pitch (landing/pitch.html), /payg-pitch-deck.pdf and one
// image per slide (/slide-N.png). Rendered from docs/submission/deck/deck.html by
// docs/submission/deck/render.sh into the pitch/ directory next to this file.
export const PITCH_SLIDE_COUNT = 7;
export const PITCH_ASSET_FILES = [
  "payg-pitch-deck.pdf",
  ...Array.from({ length: PITCH_SLIDE_COUNT }, (_, i) => `slide-${i + 1}.png`),
] as const;
