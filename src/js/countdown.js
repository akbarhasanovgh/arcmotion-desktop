// countdown.js — 3-2-1 overlay shown on the target display before capture.
// The window is click-through; when the count reaches zero we tell main to
// close it, which resolves the toolbar's `runCountdown` call.

(function () {
  const el = document.getElementById('num');
  let n = window.motion && window.motion.countdownSeconds ? window.motion.countdownSeconds() : 3;
  el.textContent = String(n);

  const timer = setInterval(() => {
    n -= 1;
    if (n <= 0) {
      clearInterval(timer);
      window.motion.countdownDone();
      return;
    }
    el.textContent = String(n);
    // Restart the pop animation for each digit.
    el.style.animation = 'none';
    void el.offsetWidth;
    el.style.animation = '';
  }, 1000);
})();
