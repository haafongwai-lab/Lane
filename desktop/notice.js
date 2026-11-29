const page = document.documentElement;
const shell = document.body;
const card = document.getElementById("notice");
const title = document.getElementById("notice-title");
const closeButton = document.getElementById("notice-close");

const bridge = window.laneNotice;
let hideTimer = 0;
let lifeMs = 9000;
let hovering = false;
let leaving = false;

function arm() {
  clearTimeout(hideTimer);
  if (hovering) return;
  hideTimer = setTimeout(dismiss, lifeMs);
}

function dismiss() {
  if (leaving) return;
  leaving = true;
  shell.classList.add("leaving");
  setTimeout(() => bridge?.close(), 150);
}

function paint(payload) {
  if (!payload) return;
  leaving = false;
  shell.classList.remove("leaving");
  page.dataset.theme = payload.dark ? "dark" : "light";
  title.textContent = payload.title || "停滞报警";
  lifeMs = Math.max(3000, Number(payload.lifeMs) || 9000);
  shell.classList.add("ready");
  arm();
}

card.addEventListener("mouseenter", () => {
  hovering = true;
  clearTimeout(hideTimer);
});
card.addEventListener("mouseleave", () => {
  hovering = false;
  arm();
});
card.addEventListener("click", () => bridge?.open());
closeButton.addEventListener("click", (event) => {
  event.stopPropagation();
  dismiss();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") dismiss();
});

bridge?.onData(paint);
bridge?.ready();