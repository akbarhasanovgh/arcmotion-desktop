(function () {
  const $ = (sel) => document.querySelector(sel);
  const form = $('#license-form');
  const input = $('#license-key');
  const errorEl = $('#license-error');
  const submitBtn = $('#license-submit');
  const lead = $('#license-lead');

  function setBusy(busy) {
    submitBtn.disabled = busy;
    input.disabled = busy;
    submitBtn.textContent = busy ? 'Activating…' : 'Activate';
  }

  function showError(msg) {
    errorEl.textContent = msg || '';
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    showError('');
    const key = input.value.trim();
    if (!key) {
      showError('Enter your license key.');
      input.focus();
      return;
    }
    setBusy(true);
    try {
      const res = await window.motion.activateLicense(key);
      if (!res || !res.ok) {
        showError((res && res.error) || 'Activation failed. Try again.');
        setBusy(false);
        return;
      }
      showError('');
      lead.textContent = 'Activated. Opening ArcMotion…';
    } catch (err) {
      showError('Activation failed. Try again.');
      setBusy(false);
    }
  });

  $('#license-buy').addEventListener('click', () => {
    window.motion.openPurchasePage().catch(() => {});
  });

  $('#license-quit').addEventListener('click', () => {
    window.motion.quitApp();
  });

  $('#license-support').addEventListener('click', (e) => {
    e.preventDefault();
    window.motion.openSupportEmail().catch(() => {});
  });

  input.focus();
})();
