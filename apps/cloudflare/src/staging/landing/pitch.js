// /pitch: the interactive slide deck. Plain ES module, no framework and no dependency; loaded from
// 'self' (CSP script-src 'self', no inline script). Without JavaScript every slide stays visible,
// stacked, and the controls stay hidden.
//   Prev / Next buttons, ← → Space (Shift+Space back), PageUp / PageDown, Home / End, F for fullscreen,
//   touch swipe, a progress bar of per-slide buttons, a "1 / 7" counter, #slide-N deep links, and a
//   polite live region that announces each change.

const deck = document.getElementById("deck");
if (deck) init(deck);

function init(deck) {
  const slides = [...deck.querySelectorAll(".slide")];
  const n = slides.length;
  const q = (id) => deck.querySelector(`[data-testid="${id}"]`);
  const controls = q("controls");
  const prev = q("prev");
  const next = q("next");
  const counter = q("counter");
  const progress = q("progress");
  const fsButton = q("fullscreen");
  const live = q("live");
  const hint = deck.querySelector(".hint");
  const stage = q("stage");
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const title = (s) => s.getAttribute("aria-label").replace(/^\d+ of \d+: /, "");

  const dots = slides.map((s, i) => {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("aria-label", `Slide ${i + 1}: ${title(s)}`);
    b.addEventListener("click", () => go(i));
    li.append(b);
    progress.append(li);
    return b;
  });

  let current = -1;
  function go(i, { announce = true, updateHash = true } = {}) {
    const to = Math.max(0, Math.min(n - 1, i));
    if (to === current) return;
    const from = current;
    const hadFocus = from >= 0 && slides[from].contains(document.activeElement);
    slides.forEach((s, k) => {
      s.hidden = k !== to;
      s.classList.remove("enter", "fwd", "back");
    });
    const s = slides[to];
    if (from >= 0 && !reduceMotion.matches) {
      void s.offsetWidth; // restart the animation
      s.classList.add("enter", to > from ? "fwd" : "back");
    }
    current = to;
    counter.textContent = `${to + 1} / ${n}`;
    prev.disabled = to === 0;
    next.disabled = to === n - 1;
    dots.forEach((d, k) => {
      d.classList.toggle("done", k < to);
      if (k === to) d.setAttribute("aria-current", "step");
      else d.removeAttribute("aria-current");
    });
    deck.dataset.current = String(to + 1);
    if (announce) live.textContent = `Slide ${to + 1} of ${n}: ${title(s)}`;
    if (updateHash && from >= 0) history.replaceState(null, "", `#slide-${to + 1}`);
    if (hadFocus) s.focus({ preventScroll: true });
  }
  const step = (d) => go(current + d);

  slides.forEach((s) => s.setAttribute("tabindex", "-1"));
  prev.addEventListener("click", () => step(-1));
  next.addEventListener("click", () => step(1));

  const fromHash = () => {
    const m = /^#slide-(\d+)$/.exec(location.hash);
    return m ? Number(m[1]) - 1 : 0;
  };
  window.addEventListener("hashchange", () => go(fromHash(), { updateHash: false }));

  // ---- keyboard ----
  const typing = (el) => el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
  const activatable = (el) => el instanceof HTMLElement && /^(BUTTON|A|SUMMARY)$/.test(el.tagName);
  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || typing(e.target)) return;
    let d = null;
    switch (e.key) {
      case "ArrowRight":
      case "PageDown":
        d = 1;
        break;
      case "ArrowLeft":
      case "PageUp":
        d = -1;
        break;
      case " ":
        // Space presses a focused button or link, except a slide indicator: after a click on one, Space
        // still moves through the deck.
        if (activatable(e.target) && !progress.contains(e.target)) return;
        d = e.shiftKey ? -1 : 1;
        break;
      case "Home":
        e.preventDefault();
        go(0);
        return;
      case "End":
        e.preventDefault();
        go(n - 1);
        return;
      case "f":
      case "F":
        e.preventDefault();
        toggleFullscreen();
        return;
      case "Escape":
        if (deck.classList.contains("is-full")) setPseudo(false);
        return;
      default:
        return;
    }
    e.preventDefault();
    step(d);
  });

  // ---- touch swipe (touch only, so mouse text selection is unaffected) ----
  let t0 = null;
  stage.addEventListener(
    "touchstart",
    (e) => {
      t0 = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
    },
    { passive: true },
  );
  stage.addEventListener(
    "touchend",
    (e) => {
      if (!t0 || e.changedTouches.length !== 1) return;
      const dx = e.changedTouches[0].clientX - t0.x;
      const dy = e.changedTouches[0].clientY - t0.y;
      t0 = null;
      if (Math.abs(dx) >= 50 && Math.abs(dx) > 1.5 * Math.abs(dy) && !String(window.getSelection() ?? "")) step(dx < 0 ? 1 : -1);
    },
    { passive: true },
  );

  // ---- fullscreen: the Fullscreen API where it exists, else a fixed overlay (e.g. iPhone Safari) ----
  const nativeFs = typeof deck.requestFullscreen === "function" && document.fullscreenEnabled !== false;
  const isFull = () => document.fullscreenElement === deck || deck.classList.contains("is-full");
  function syncFs() {
    const on = isFull();
    fsButton.setAttribute("aria-pressed", String(on));
    fsButton.textContent = on ? "Exit fullscreen" : "Fullscreen";
    deck.dataset.fullscreen = String(on);
  }
  function setPseudo(on) {
    deck.classList.toggle("is-full", on);
    document.body.classList.toggle("no-scroll", on);
    syncFs();
  }
  async function toggleFullscreen() {
    if (isFull()) {
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
      else setPseudo(false);
      return;
    }
    if (nativeFs) {
      try {
        await deck.requestFullscreen();
        return;
      } catch {
        // refused (e.g. not allowed here): fall back to the overlay
      }
    }
    setPseudo(true);
  }
  fsButton.addEventListener("click", toggleFullscreen);
  document.addEventListener("fullscreenchange", syncFs);

  controls.hidden = false;
  if (hint) hint.hidden = false;
  deck.classList.add("js");
  go(fromHash(), { announce: false, updateHash: false });
  syncFs();
}
