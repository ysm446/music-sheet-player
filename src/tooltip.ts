// マウスを乗せたときの説明を、OS のツールチップではなく、アプリが描く吹き出しで出す。
//
// これまでどおり HTML の `title` や `el.title = "..."` で書けばよい。`title` が付いたら
// すぐ `data-tip` へ移して `title` を外すので、OS のツールチップは出ない。

const SHOW_DELAY = 500; // 乗せてから出るまで（ms）
const SWITCH_DELAY = 80; // 吹き出しが消えた直後に、別の要素へ移ったとき（ms）
const SWITCH_WINDOW = 400; // 「直後」とみなす時間（ms）
const GAP = 8; // 要素と吹き出しの間（px）
const CURSOR_GAP = 20; // カーソルの下に出すときの間（px）
const EDGE = 6; // ウインドウの端との間（px）
/** これより大きい要素では、要素ではなくカーソルのそばに出す。 */
const ANCHOR_MAX_WIDTH = 320;
const ANCHOR_MAX_HEIGHT = 56;

const TIP = "data-tip";
/** `title` から `aria-label` を作った要素の印（`title` が変わったら付け直す）。 */
const TIP_LABEL = "data-tip-label";

const tip = document.createElement("div");
tip.className = "tooltip";
tip.setAttribute("role", "tooltip");
// popover にすると、設定のウインドウ（モーダルの dialog）より上に出る。
tip.popover = "manual";

let current: Element | null = null;
let timer: number | undefined;
let visible = false;
let hiddenAt = -Infinity;
let mouseX = 0;
let mouseY = 0;

/** `title` を `data-tip` へ移す。 */
function adopt(el: Element): void {
  const title = el.getAttribute("title");
  if (title === null) return;
  el.removeAttribute("title");
  if (title) el.setAttribute(TIP, title);
  else el.removeAttribute(TIP);

  // `title` が名前の代わりになっていた入力欄は、読み上げ用の名前を残す。
  const control = el instanceof HTMLSelectElement || el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
  if (control && (el.hasAttribute(TIP_LABEL) || (!el.hasAttribute("aria-label") && !el.labels?.length))) {
    if (title) {
      el.setAttribute("aria-label", title);
      el.setAttribute(TIP_LABEL, "");
    } else {
      el.removeAttribute("aria-label");
      el.removeAttribute(TIP_LABEL);
    }
  }

  if (el === current) {
    if (!title) hide();
    else if (visible) {
      tip.textContent = title;
      place();
    }
  }
}

function adoptTree(root: Element): void {
  if (root.hasAttribute("title")) adopt(root);
  for (const el of root.querySelectorAll("[title]")) adopt(el);
}

function place(): void {
  if (!current) return;
  const width = tip.offsetWidth;
  const height = tip.offsetHeight;
  const rect = current.getBoundingClientRect();
  let left: number;
  let top: number;
  if (rect.width > ANCHOR_MAX_WIDTH || rect.height > ANCHOR_MAX_HEIGHT) {
    left = mouseX - width / 2;
    top = mouseY + CURSOR_GAP;
    if (top + height > window.innerHeight - EDGE) top = mouseY - GAP - height;
  } else {
    left = rect.left + rect.width / 2 - width / 2;
    top = rect.bottom + GAP;
    if (top + height > window.innerHeight - EDGE) top = rect.top - GAP - height;
  }
  left = Math.max(EDGE, Math.min(left, window.innerWidth - EDGE - width));
  top = Math.max(EDGE, top);
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
}

function show(): void {
  timer = undefined;
  const text = current?.isConnected ? current.getAttribute(TIP) : null;
  if (!text) {
    current = null;
    return;
  }
  tip.textContent = text;
  // 出し直して、あとから開いた dialog よりも上に重ねる。
  if (tip.matches(":popover-open")) tip.hidePopover();
  tip.showPopover();
  visible = true;
  place();
}

function hide(): void {
  if (timer !== undefined) {
    window.clearTimeout(timer);
    timer = undefined;
  }
  current = null;
  if (!visible) return;
  visible = false;
  hiddenAt = performance.now();
  if (tip.matches(":popover-open")) tip.hidePopover();
}

function enter(el: Element): void {
  hide();
  current = el;
  const delay = performance.now() - hiddenAt < SWITCH_WINDOW ? SWITCH_DELAY : SHOW_DELAY;
  timer = window.setTimeout(show, delay);
}

/** アプリが描くツールチップを有効にする。起動時に 1 回だけ呼ぶ。 */
export function initTooltips(): void {
  document.body.append(tip);
  adoptTree(document.documentElement);

  new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "attributes") {
        adopt(record.target as Element);
      } else {
        for (const node of record.addedNodes) {
          if (node instanceof Element) adoptTree(node);
        }
      }
    }
    // 乗せていた要素が作り直されて消えた場合。
    if (current && !current.isConnected) hide();
  }).observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["title"],
  });

  document.addEventListener("pointermove", (event) => {
    mouseX = event.clientX;
    mouseY = event.clientY;
  });

  document.addEventListener("pointerover", (event) => {
    if (event.pointerType !== "mouse") return;
    mouseX = event.clientX;
    mouseY = event.clientY;
    // ボタンを押している間（ドラッグ中）は出さない。
    const target = event.buttons === 0 && event.target instanceof Element ? event.target.closest(`[${TIP}]`) : null;
    if (target === current) return;
    if (target) enter(target);
    else hide();
  });

  document.documentElement.addEventListener("pointerleave", hide);
  document.addEventListener("pointerdown", hide, true);
  document.addEventListener("keydown", hide, true);
  document.addEventListener("wheel", hide, { capture: true, passive: true });
  document.addEventListener("scroll", hide, true);
  window.addEventListener("blur", hide);
}
