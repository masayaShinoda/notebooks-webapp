/*
 * Offline-resilient autosave for the note editor.
 *
 * The editor's textarea already holds the note's full plaintext (server-
 * rendered on load), so typing itself has no network dependency -- nothing
 * changes there. What's missing without this file:
 *
 *   1. A failed autosave (offline, or a transient server error) looks
 *      identical to a successful one, so "Unsaved changes" silently clears
 *      when it shouldn't.
 *   2. Nothing retries a failed save once the connection returns.
 *   3. Closing the tab/browser while offline loses whatever wasn't yet
 *      synced.
 *
 * This script fixes all three by piggybacking on the *existing* save flow
 * (the `save` htmx trigger + POST to note_save) rather than adding a new
 * endpoint: every save attempt snapshots the form into localStorage, the
 * snapshot is cleared on confirmed success, and reconnecting (or reopening
 * a note with a leftover snapshot) re-fires the same save.
 *
 * Deliberately does NOT use the Background Sync API (retrying while the tab
 * is closed) -- it's Chromium-only. Every resync trigger here is a
 * foreground signal (`online`, page load, htmx settle), which behaves
 * identically in Firefox, Chrome and Safari.
 *
 * Security note: a pending draft sits in localStorage as plaintext until it
 * syncs, outside the server's per-user envelope encryption. Kept narrow on
 * purpose -- see writeDraft()/MAX_DRAFT_AGE_MS below.
 */
(function () {
  'use strict';

  var DRAFT_PREFIX = 'notebooks:draft:v1:';
  var MAX_DRAFT_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

  function draftKey(noteId) {
    return DRAFT_PREFIX + noteId;
  }

  function readDraft(noteId) {
    var raw;
    try {
      raw = localStorage.getItem(draftKey(noteId));
    } catch (e) {
      return null; // localStorage unavailable (private mode, disabled, ...)
    }
    if (!raw) return null;
    var draft;
    try {
      draft = JSON.parse(raw);
    } catch (e) {
      return null;
    }
    if (!draft || typeof draft.capturedAt !== 'number') return null;
    if (Date.now() - draft.capturedAt > MAX_DRAFT_AGE_MS) {
      clearDraft(noteId);
      return null;
    }
    return draft;
  }

  function writeDraft(noteId, draft) {
    try {
      localStorage.setItem(draftKey(noteId), JSON.stringify(draft));
      return true;
    } catch (e) {
      // Storage full/unavailable: offline resilience degrades to
      // in-memory-only for this tab (see the beforeunload guard below).
      return false;
    }
  }

  function clearDraft(noteId) {
    try {
      localStorage.removeItem(draftKey(noteId));
    } catch (e) {
      // ignore
    }
  }

  function isSaveForm(elt) {
    return !!elt && elt.id === 'note-editor-form';
  }

  function getForm() {
    return document.getElementById('note-editor-form');
  }

  function fieldValue(form, name) {
    var field = form.querySelector('[name="' + name + '"]');
    return field ? field.value : '';
  }

  function formSnapshot(form) {
    return {
      notebookId: form.dataset.notebookId,
      noteId: form.dataset.noteId,
      title: fieldValue(form, 'title'),
      body: fieldValue(form, 'body'),
      baseUpdatedAt: form.dataset.updatedAt || null,
      capturedAt: Date.now(),
    };
  }

  function applyDraftToForm(form, draft) {
    var titleField = form.querySelector('[name="title"]');
    var bodyField = form.querySelector('[name="body"]');
    if (titleField && typeof draft.title === 'string') titleField.value = draft.title;
    if (bodyField && typeof draft.body === 'string') bodyField.value = draft.body;
  }

  function appStore() {
    return window.Alpine ? Alpine.store('app') : null;
  }

  // --- Retry with backoff after a failed save (offline, 5xx, timeout).
  // Deliberately NOT for 401/403 (the user has to sign in or reload -- see
  // the banner in base.html), 422 (resending the same content fails the same
  // way) or 404 (the note is gone).
  var RETRY_DELAYS_MS = [2000, 5000, 15000, 30000];
  var retryAttempt = 0;
  var retryTimer = null;

  function cancelRetry() {
    clearTimeout(retryTimer);
    retryTimer = null;
  }

  function scheduleRetry() {
    cancelRetry();
    var delay = RETRY_DELAYS_MS[Math.min(retryAttempt, RETRY_DELAYS_MS.length - 1)];
    retryAttempt++;
    retryTimer = setTimeout(function () {
      retryTimer = null;
      var form = getForm();
      if (form && window.htmx) htmx.trigger(form, 'save');
    }, delay);
  }

  // Exposed for the editor's "Retry now" button.
  window.notebooksRetrySave = function () {
    cancelRetry();
    var form = getForm();
    if (form && window.htmx) htmx.trigger(form, 'save');
  };

  // --- Draft persistence, piggybacked on the existing save cycle.
  var storageOk = true;

  document.addEventListener('htmx:beforeRequest', function (evt) {
    var form = evt.detail.elt;
    if (!isSaveForm(form) || !form.dataset.noteId) return;
    cancelRetry();
    storageOk = writeDraft(form.dataset.noteId, formSnapshot(form));
  });

  document.addEventListener('htmx:afterRequest', function (evt) {
    var form = evt.detail.elt;
    if (!isSaveForm(form)) return;
    var store = appStore();
    var status = evt.detail.xhr ? evt.detail.xhr.status : 0;
    if (evt.detail.successful) {
      clearDraft(form.dataset.noteId);
      retryAttempt = 0;
      if (store) store.saveError = null;
      return;
    }
    // Network failures (status 0) are handled by sendError/timeout below:
    // htmx fires afterRequest first, and an aborted request needs nothing.
    if (!store || status === 0) return;
    if (status === 401 || status === 403) {
      store.saveError = null; // the banner explains it
    } else if (status === 422) {
      store.saveError = 'rejected';
    } else if (status === 404) {
      store.saveError = 'gone';
    } else {
      store.saveError = 'server';
      scheduleRetry();
    }
  });

  function onNetworkFailure(evt) {
    if (!isSaveForm(evt.detail.elt)) return;
    var store = appStore();
    if (store) store.saveError = null; // app-errors.js sets `offline`
    scheduleRetry();
  }
  document.addEventListener('htmx:sendError', onNetworkFailure);
  document.addEventListener('htmx:timeout', onNetworkFailure);

  // Cheap extra flush: a tab can close mid-debounce (typed, then closed
  // within the 1.5s window) before any htmx:beforeRequest fires.
  window.addEventListener('pagehide', function () {
    var form = getForm();
    if (form && form.dataset.noteId) writeDraft(form.dataset.noteId, formSnapshot(form));
  });

  // Normally a draft in localStorage makes leaving safe. Only when storage
  // is unavailable (private mode, quota full) would unsaved text be lost, so
  // only then ask the browser to confirm.
  window.addEventListener('beforeunload', function (evt) {
    var form = getForm();
    if (!form || storageOk || !window.Alpine) return;
    var scope = Alpine.$data(form);
    if (scope && scope.dirty) {
      evt.preventDefault();
      evt.returnValue = '';
    }
  });

  // --- Resync on reconnect.
  window.addEventListener('online', function () {
    cancelRetry();
    retryAttempt = 0;
    var form = getForm();
    if (form && window.htmx) htmx.trigger(form, 'save');
  });

  // --- Orphaned-draft recovery: the tab/browser closed while offline and
  // was reopened later. Two hook points because the app mixes full page
  // loads with htmx fragment swaps (same pattern as workspace.html's
  // document-level `x-on:htmx:after-swap.window` listener).
  function recoverDraftForOpenNote() {
    var form = getForm();
    if (!form || !form.dataset.noteId) return;
    var draft = readDraft(form.dataset.noteId);
    if (!draft) return;
    applyDraftToForm(form, draft);
    if (window.Alpine) {
      var scope = Alpine.$data(form);
      if (scope) scope.dirty = true;
    }
    // If online, this syncs right away; if not, it fails the same way any
    // other save does and is retried with backoff.
    if (window.htmx) htmx.trigger(form, 'save');
  }

  document.addEventListener('DOMContentLoaded', recoverDraftForOpenNote);
  document.addEventListener('htmx:afterSettle', function (evt) {
    // Only for a swap that just opened/replaced the editor pane (matching
    // workspace.html's own `target.id === 'editor-pane'` check) -- not for
    // the save/preview forms' own narrower swaps (#save-status,
    // #preview-pane), which would otherwise re-trigger recovery (and thus
    // another `save`) after every autosave tick while offline.
    if (evt.detail.target && evt.detail.target.id === 'editor-pane') {
      // A different note (or none) is open now: the old one's save state
      // and pending retry no longer apply.
      cancelRetry();
      retryAttempt = 0;
      var store = appStore();
      if (store) store.saveError = null;
      recoverDraftForOpenNote();
    }
  });
})();
