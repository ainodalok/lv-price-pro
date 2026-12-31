// Fenix-safe dedicated permissions page for opt-in dual-site meta-search (Salidzini + KurPirkt).
// CRITICAL: permissions.request() is invoked SYNCHRONOUSLY on the very first line of the click handler
// with ZERO awaits beforehand to preserve user-gesture activation across Firefox Desktop, Fenix & Chromium.

import {
  META_PERM_PENDING_KEY,
  META_PERM_STATE_KEY,
  META_SEARCH_ORIGINS,
} from '../core/constants.js';
import { loadSettings, saveSettings } from '../core/storage.js';

const api =
  typeof browser !== 'undefined' && browser?.runtime
    ? browser
    : typeof chrome !== 'undefined'
      ? chrome
      : null;

const isBrowserApi = typeof browser !== 'undefined' && Boolean(browser?.runtime);

function requestPermissionsSync() {
  const req = { origins: META_SEARCH_ORIGINS };
  if (isBrowserApi && api?.permissions?.request) {
    return api.permissions.request(req);
  }
  if (api?.permissions?.request) {
    return new Promise((resolve) => {
      try {
        api.permissions.request(req, (granted) => {
          if (api.runtime?.lastError) resolve(false);
          else resolve(Boolean(granted));
        });
      } catch {
        resolve(false);
      }
    });
  }
  return Promise.resolve(false);
}

async function containsPermissions() {
  if (!api?.permissions?.contains) return false;
  const req = { origins: META_SEARCH_ORIGINS };
  try {
    if (isBrowserApi) {
      return Boolean(await api.permissions.contains(req));
    }
    return await new Promise((resolve) => {
      try {
        api.permissions.contains(req, (res) => {
          if (api.runtime?.lastError) resolve(false);
          else resolve(Boolean(res));
        });
      } catch {
        resolve(false);
      }
    });
  } catch {
    return false;
  }
}

async function removePermissions() {
  if (!api?.permissions?.remove) return false;
  const req = { origins: META_SEARCH_ORIGINS };
  try {
    if (isBrowserApi) {
      return Boolean(await api.permissions.remove(req));
    }
    return await new Promise((resolve) => {
      try {
        api.permissions.remove(req, (removed) => {
          if (api.runtime?.lastError) resolve(false);
          else resolve(Boolean(removed));
        });
      } catch {
        resolve(false);
      }
    });
  } catch {
    return false;
  }
}

function setStorageRaw(obj) {
  if (!api?.storage?.local?.set) return;
  try {
    if (isBrowserApi) {
      api.storage.local.set(obj).catch(() => {});
    } else {
      api.storage.local.set(obj, () => {});
    }
  } catch {
    // ignore
  }
}

function removeStorageKey(key) {
  if (!api?.storage?.local?.remove) return;
  try {
    if (isBrowserApi) {
      api.storage.local.remove(key).catch(() => {});
    } else {
      api.storage.local.remove(key, () => {});
    }
  } catch {
    // ignore
  }
}

async function closeCurrentTab() {
  try {
    if (isBrowserApi && api?.tabs?.getCurrent && api?.tabs?.remove) {
      const tab = await api.tabs.getCurrent();
      if (tab?.id != null) {
        await api.tabs.remove(tab.id);
        return;
      }
    } else if (api?.tabs?.getCurrent && api?.tabs?.remove) {
      const closed = await new Promise((resolve) => {
        try {
          api.tabs.getCurrent((tab) => {
            if (api.runtime?.lastError || tab?.id == null) {
              resolve(false);
              return;
            }
            api.tabs.remove(tab.id, () => resolve(!api.runtime?.lastError));
          });
        } catch {
          resolve(false);
        }
      });
      if (closed) return;
    }
  } catch {
    // fallback to window.close
  }
  try {
    window.close();
  } catch {
    // ignore
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  const statusEl = document.getElementById('perm-status');
  const grantBtn = document.getElementById('btn-grant');
  const closeBtn = document.getElementById('btn-close');
  const revokeBtn = document.getElementById('btn-revoke');

  const renderStatus = (granted, customMessage = '') => {
    statusEl.classList.remove('is-granted', 'is-warn');
    if (granted) {
      statusEl.classList.add('is-granted');
      statusEl.textContent = customMessage || 'Разрешение активно — вкладку можно закрыть';
      grantBtn.classList.add('is-hidden');
      closeBtn.classList.remove('is-hidden');
      revokeBtn.classList.remove('is-hidden');
    } else {
      if (customMessage) statusEl.classList.add('is-warn');
      statusEl.textContent =
        customMessage || 'Разрешение ещё не выдано — общий поиск S + K выключен.';
      grantBtn.classList.remove('is-hidden');
      closeBtn.classList.add('is-hidden');
      revokeBtn.classList.add('is-hidden');
    }
  };

  const settings = await loadSettings();
  document.documentElement.setAttribute('data-theme', settings.theme === 'light' ? 'light' : 'dark');

  const initialGranted = await containsPermissions();
  renderStatus(initialGranted);

  const finishGrant = async (permPromise) => {
    let granted = false;
    try {
      granted = Boolean(await permPromise);
    } catch {
      granted = false;
    }

    if (granted) {
      removeStorageKey(META_PERM_PENDING_KEY);
      setStorageRaw({
        [META_PERM_STATE_KEY]: { granted: true, updatedAt: Date.now() },
      });
      const latest = await loadSettings();
      latest.metaSearchEnabled = true;
      await saveSettings(latest);
      renderStatus(true, 'Разрешение активно — вкладку можно закрыть');
    } else {
      const stillGranted = await containsPermissions();
      renderStatus(
        stillGranted,
        stillGranted
          ? 'Разрешение активно — вкладку можно закрыть'
          : 'Разрешение не было выдано. Вы можете включить его позже в любой момент.'
      );
    }
  };

  // Synchronous first line: requestPermissionsSync() BEFORE any await!
  grantBtn.addEventListener('click', () => {
    const permPromise = requestPermissionsSync();
    setStorageRaw({ [META_PERM_PENDING_KEY]: Date.now() });
    finishGrant(permPromise);
  });

  revokeBtn.addEventListener('click', async () => {
    await removePermissions();
    const stillGranted = await containsPermissions();
    setStorageRaw({
      [META_PERM_STATE_KEY]: { granted: stillGranted, updatedAt: Date.now() },
    });
    const latest = await loadSettings();
    latest.metaSearchEnabled = false;
    await saveSettings(latest);
    renderStatus(
      stillGranted,
      stillGranted
        ? 'Не удалось отозвать разрешение — проверьте настройки расширений браузера.'
        : 'Разрешение отозвано. Общий поиск S + K выключен.'
    );
  });

  closeBtn.addEventListener('click', () => {
    closeCurrentTab();
  });

  const syncFromPermissionEvent = async () => {
    const granted = await containsPermissions();
    renderStatus(granted);
  };

  if (api?.permissions?.onAdded?.addListener) {
    api.permissions.onAdded.addListener(() => {
      syncFromPermissionEvent().catch(() => {});
    });
  }
  if (api?.permissions?.onRemoved?.addListener) {
    api.permissions.onRemoved.addListener(() => {
      syncFromPermissionEvent().catch(() => {});
    });
  }
});
