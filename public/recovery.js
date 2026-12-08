'use strict';
(() => {
const $ = id => document.getElementById(id);
const MAX_SIZE = 11 * 1024 * 1024;
let backup = null;
let restoring = false;
const dialog = $('backup-recovery-dialog');
if (!$('restore') || !$('file')) return;
async function requestJSON(url, options = {}, timeout = 45000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal, cache: 'no-store' });
    const result = await response.json().catch(error => { if (controller.signal.aborted) throw error; return {}; });
    return { response, result };
  } finally { clearTimeout(timer); }
}

function counts(data) {
  return { managers: data.managers.length, payments: data.payments.length, ledger: data.ledger.length };
}
function message(text, error = false) {
  $('result').textContent = text;
  $('result').style.color = error ? '#ffc18e' : '#00ff85';
}
async function loadStatus() {
  try {
    const { response, result: info } = await requestJSON('/api/recovery/status', {}, 10000);
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const c = info.counts || {};
    $('service-status').textContent = info.recoveryRequired
      ? 'RECOVERY MODE: live operations are paused until you upload a verified backup. '
        + 'Currently loaded: ' + (c.managers || 0) + ' managers / '
        + (c.payments || 0) + ' payments / ' + (c.ledger || 0) + ' ledger records.'
      : 'DLeague is active. Restore only if you have a verified, newer backup. '
        + 'Currently loaded: ' + (c.managers || 0) + ' managers / '
        + (c.payments || 0) + ' payments / ' + (c.ledger || 0) + ' ledger records.';
    $('service-status').classList.toggle('warn', !!info.recoveryRequired);
  } catch (error) {
    $('service-status').textContent = 'Could not read server recovery status: ' + error.message;
  }
}
$('file').addEventListener('change', async () => {
  backup = null;
  $('restore').disabled = true;
  $('preview').classList.add('hidden');
  const file = $('file').files[0];
  if (!file) return;
  if (file.size > MAX_SIZE) return message('This backup exceeds the 11 MB upload limit.', true);
  try {
    const parsed = JSON.parse(await file.text());
    if (!parsed || !Array.isArray(parsed.managers) ||
        !Array.isArray(parsed.payments) || !Array.isArray(parsed.ledger) ||
        !parsed.settings || parsed.managers.length < 2) {
      throw new Error('Choose a FULL export containing managers, payments, ledger and settings.');
    }
    backup = parsed;
    const c = counts(parsed);
    $('preview').textContent = 'Backup: ' + file.name + ' • ' +
      c.managers + ' managers • ' + c.payments + ' payments • ' +
      c.ledger + ' ledger records.';
    $('preview').classList.remove('hidden');
    $('restore').disabled = false;
    message('Backup loaded. Check the counts, then select Verify & Restore.');
  } catch (error) {
    message('Invalid backup: ' + error.message, true);
  }
});
$('restore').addEventListener('click', async () => {
  if (!backup || restoring) return;
  const secret = $('backup-secret').value.trim();
  if (!secret) return message('Enter your private EXPORT_TOKEN.', true);
  restoring = true;
  if ($('recovery-close')) $('recovery-close').disabled = true;
  $('restore').disabled = true;
  $('file').disabled = true;
  $('backup-secret').disabled = true;
  message('Uploading and verifying backup. Keep this tab open. A result or timeout will be shown within 45 seconds.');
  try {
    const { response, result } = await requestJSON('/api/admin/restore-from-export', {
      method: 'POST',
      headers: {
        'x-export-token': secret,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ data: backup })
    });
    if (!response.ok || !result.ok) throw new Error(result.error || 'Restore failed (HTTP ' + response.status + ')');
    message('Backup restored successfully! ' + (result.message || '') +
      '\nReload DLeague and sign in again. Please download a fresh backup after changes.');
    $('backup-secret').value = '';
    $('file').value = '';
    backup = null;
    await loadStatus();
  } catch (error) {
    if (error.name === 'AbortError' || error instanceof TypeError) {
      message('No confirmation received. The server may still have saved the backup. Check the current counts above before retrying; do not replace your original backup.', true);
    } else {
      message('Restore not confirmed: ' + error.message, true);
    }
    await loadStatus();
  } finally {
    restoring = false;
    if ($('recovery-close')) $('recovery-close').disabled = false;
    $('file').disabled = false;
    $('backup-secret').disabled = false;
    $('restore').disabled = !backup;
  }
});
if (dialog) {
  window.openDLeagueRecovery = () => {
    if (!dialog.open) dialog.showModal();
    loadStatus();
  };
  $('recovery-close').addEventListener('click', () => {
    if (!restoring) dialog.close();
  });
  dialog.addEventListener('cancel', event => { if (restoring) event.preventDefault(); });
  dialog.addEventListener('close', () => {
    backup = null;
    $('backup-secret').value = '';
    $('file').value = '';
    $('restore').disabled = true;
    $('preview').classList.add('hidden');
    message('');
  });
} else loadStatus();
})();
