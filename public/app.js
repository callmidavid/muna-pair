(function () {
  'use strict';

  const form = document.getElementById('pairForm');
  const phoneInput = document.getElementById('phone');
  const submitBtn = document.getElementById('submitBtn');
  const btnLabel = submitBtn.querySelector('.btn-label');
  const alertBox = document.getElementById('alert');
  const codePanel = document.getElementById('codePanel');
  const codeEl = document.getElementById('pairingCode');
  const progressText = document.getElementById('progressText');
  const successPanel = document.getElementById('successPanel');
  const sessionEl = document.getElementById('sessionId');
  const envSnippet = document.getElementById('envSnippet');
  const copyBtn = document.getElementById('copyBtn');
  const copyCodeBtn = document.getElementById('copyCodeBtn');
  const againBtn = document.getElementById('againBtn');
  const cancelBtn = document.getElementById('cancelBtn');

  const POLL_INTERVAL = 2000;
  const POLL_LIMIT = 150; // ~5 minutes

  let pollTimer = null;
  let pollCount = 0;
  let currentId = null;

  function showAlert(message) {
    alertBox.textContent = message;
    alertBox.hidden = false;
  }

  function clearAlert() {
    alertBox.hidden = true;
    alertBox.textContent = '';
  }

  function setLoading(loading) {
    submitBtn.disabled = loading;
    submitBtn.classList.toggle('loading', loading);
    btnLabel.textContent = loading ? 'Requesting code…' : 'Get pairing code';
  }

  function resetUI() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    currentId = null;
    pollCount = 0;
    clearAlert();
    setLoading(false);
    codePanel.hidden = true;
    successPanel.hidden = true;
    codeEl.textContent = '····-····';
    copyCodeBtn.disabled = true;
    form.hidden = false;
  }

  function formatCode(code) {
    const text = String(code || '').trim();
    if (!text) return '····-····';
    // Baileys normally returns ABCD-EFGH; add a separator if it is bare.
    if (/^[A-Za-z0-9]{8}$/.test(text)) {
      return text.slice(0, 4).toUpperCase() + '-' + text.slice(4).toUpperCase();
    }
    return text.toUpperCase();
  }

  function showCode(entry) {
    form.hidden = true;
    successPanel.hidden = true;
    codePanel.hidden = false;
    codeEl.textContent = formatCode(entry.code);
    copyCodeBtn.disabled = !entry.code;
    progressText.textContent = 'Waiting for WhatsApp to confirm…';
  }

  function showSaving() {
    form.hidden = true;
    successPanel.hidden = true;
    codePanel.hidden = false;
    progressText.textContent = 'Linked. Saving your credentials…';
  }

  function showRestarting(entry) {
    form.hidden = true;
    successPanel.hidden = true;
    codePanel.hidden = false;
    codeEl.textContent = formatCode(entry.code);
    copyCodeBtn.disabled = !entry.code;
    progressText.textContent = 'Code accepted. Finishing WhatsApp link…';
  }

  function showSuccess(entry) {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    form.hidden = true;
    codePanel.hidden = true;
    successPanel.hidden = false;
    sessionEl.textContent = entry.sessionId;
    envSnippet.textContent = 'SESSION_ID=' + entry.sessionId + '\nKORD_DASH_URL=' + window.location.origin;
    try {
      localStorage.setItem('muna_last_session', entry.sessionId);
      localStorage.setItem('muna_last_dash', window.location.origin);
    } catch (_) {}
  }

  function showError(message) {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    setLoading(false);
    showAlert(message || 'Something went wrong. Please try again.');
    codePanel.hidden = true;
    form.hidden = false;
    btnLabel.textContent = 'Try again';
  }

  async function poll() {
    if (!currentId) return;
    const requestId = currentId;
    pollCount += 1;
    if (pollCount > POLL_LIMIT) {
      showError('The pairing request expired. Please start again.');
      return;
    }

    try {
      const res = await fetch('/api/pair/' + encodeURIComponent(requestId), {
        headers: { accept: 'application/json' },
        cache: 'no-store',
      });
      if (currentId !== requestId) return;
      const data = await res.json().catch(function () { return {}; });

      if (!res.ok) {
        showError(data.error || 'Could not read the pairing status.');
        return;
      }

      clearAlert();
      if (data.status === 'code') {
        showCode(data);
      } else if (data.status === 'saving') {
        showSaving();
      } else if (data.status === 'restarting') {
        showRestarting(data);
      } else if (data.status === 'ready') {
        showSuccess(data);
        return;
      } else if (data.status === 'error') {
        showError(data.error || 'Pairing failed. Please try again.');
        return;
      } else {
        // starting
        form.hidden = true;
        codePanel.hidden = false;
        codeEl.textContent = '· · · ·';
        copyCodeBtn.disabled = true;
        progressText.textContent = 'Contacting WhatsApp…';
      }
    } catch (err) {
      if (currentId !== requestId) return;
      showError('Lost connection to the pairing server. Check your network and try again.');
      return;
    }

    pollTimer = setTimeout(poll, POLL_INTERVAL);
  }

  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    clearAlert();

    const phone = phoneInput.value.replace(/[^\d]/g, '');
    if (phone.length < 7 || phone.length > 15) {
      showAlert('Enter your full number with country code, for example 2348012345678.');
      phoneInput.focus();
      return;
    }

    setLoading(true);
    form.hidden = true;
    codePanel.hidden = false;
    codeEl.textContent = '· · · ·';
    copyCodeBtn.disabled = true;
    progressText.textContent = 'Contacting WhatsApp…';
    successPanel.hidden = true;

    try {
      const res = await fetch('/api/pair', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ phone: phone }),
      });
      const data = await res.json().catch(function () { return {}; });

      if (!res.ok) {
        showError(data.error || 'Could not start pairing.');
        return;
      }

      currentId = data.id;
      pollCount = 0;
      setLoading(false);
      btnLabel.textContent = 'Get pairing code';
      pollTimer = setTimeout(poll, 800);
    } catch (err) {
      showError('Could not reach the pairing server. Please try again.');
    }
  });

  async function copyValue(button, value, fallbackMessage) {
    if (!value) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(value);
      } else {
        const area = document.createElement('textarea');
        area.value = value;
        area.style.position = 'fixed';
        document.body.appendChild(area);
        let copied;
        try {
          area.focus();
          area.select();
          copied = document.execCommand('copy');
        } finally {
          document.body.removeChild(area);
        }
        if (!copied) throw new Error('Clipboard copy was rejected');
      }
      const originalLabel = button.textContent;
      button.textContent = 'Copied';
      button.classList.add('copied');
      setTimeout(function () {
        button.textContent = originalLabel;
        button.classList.remove('copied');
      }, 1800);
    } catch (_) {
      showAlert(fallbackMessage);
    }
  }

  copyCodeBtn.addEventListener('click', function () {
    const value = codeEl.textContent.replace(/-/g, '').trim();
    return copyValue(copyCodeBtn, value, 'Could not copy the code. Select it and copy it manually.');
  });

  copyBtn.addEventListener('click', function () {
    const value = sessionEl.textContent || '';
    return copyValue(copyBtn, value, 'Could not copy the session ID. Select it and copy it manually.');
  });

  againBtn.addEventListener('click', function () {
    resetUI();
    phoneInput.value = '';
    phoneInput.focus();
  });

  cancelBtn.addEventListener('click', async function () {
    if (!currentId) {
      resetUI();
      return;
    }

    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    cancelBtn.disabled = true;

    try {
      const res = await fetch('/api/pair/' + encodeURIComponent(currentId), {
        method: 'DELETE',
        headers: { accept: 'application/json' },
      });
      const data = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        showAlert(data.error || 'Could not cancel the pairing request.');
        pollTimer = setTimeout(poll, POLL_INTERVAL);
        return;
      }

      resetUI();
      phoneInput.value = '';
      phoneInput.focus();
    } catch (err) {
      showAlert('Could not reach the pairing server to cancel. The request will expire automatically.');
      pollTimer = setTimeout(poll, POLL_INTERVAL);
    } finally {
      cancelBtn.disabled = false;
    }
  });

  // Restore the last successful session so a refresh does not lose it.
  try {
    const last = localStorage.getItem('muna_last_session');
    if (last && /^kord_ai-[a-f0-9]+$/.test(last)) {
      const dash = localStorage.getItem('muna_last_dash') || window.location.origin;
      showSuccess({ sessionId: last, id: last.replace('kord_ai-', ''), dash: dash });
      envSnippet.textContent = 'SESSION_ID=' + last + '\nKORD_DASH_URL=' + dash;
    }
  } catch (_) {}
})();
