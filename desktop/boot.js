/**
 * The startup cover's lifecycle, as a classic script outside the renderer's
 * module graph. A broken import anywhere in desktop/app/* used to kill the
 * whole graph — including the cover's own backstop — and the window sat on
 * the boot animation forever; from here the cover fades no matter what the
 * modules do. app.js calls laneBootOut() when the first snapshot renders.
 *
 * The cover holds for a minimum span even when the gateway answers
 * instantly - the sequence is ~2.5s long, and fading it at the first
 * snapshot cut it to a blink. A click still skips, and the 4s backstop
 * stays for a gateway that never comes up.
 */
(function () {
  var gone = false;
  var shownAt = Date.now();
  var MIN_MS = 2800;
  function fade() {
    var boot = document.getElementById("boot");
    if (!boot) return;
    boot.classList.add("gone");
    setTimeout(function () { if (boot.parentNode) boot.parentNode.removeChild(boot); }, 600);
  }
  function out() {
    if (gone) return;
    var wait = Math.max(0, MIN_MS - (Date.now() - shownAt));
    if (wait > 0) { setTimeout(out, wait + 30); return; }
    gone = true;
    fade();
  }
  // A click during the minimum hold means "skip now", not "queue the fade".
  document.getElementById("boot").addEventListener("click", function () {
    gone = true;
    fade();
  });
  setTimeout(out, 4000 + MIN_MS);
  window.laneBootOut = out;
})();
