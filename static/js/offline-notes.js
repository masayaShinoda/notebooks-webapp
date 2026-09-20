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
    } catch (e) {
      // Storage full/unavailable: offline resilience degrades to
      // in-memory-only for this tab. Nothing else to do here.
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

  function setOffline(value) {
    if (!window.Alpine) return;
    var store = Alpine.store('offline');
    if (store) store.value = value;
  }

  // --- Alpine store: registered before Alpine itself runs (this script
  // must be loaded before alpine.min.js -- see templates/base.html), so we
  // hook the 'alpine:init' event Alpine fires just before it processes the
  // DOM, rather than calling Alpine.store() directly.
  document.addEventListener('alpine:init', function () {
    Alpine.store('offline', { value: !navigator.onLine });
  });

  // --- Draft persistence, piggybacked on the existing save cycle.
  document.addEventListener('htmx:beforeRequest', function (evt) {
    var form = evt.detail.elt;
    if (!isSaveForm(form) || !form.dataset.noteId) return;
    writeDraft(form.dataset.noteId, formSnapshot(form));
  });

  document.addEventListener('htmx:afterRequest', function (evt) {
    var form = evt.detail.elt;
    if (!isSaveForm(form)) return;
    if (evt.detail.successful) {
      clearDraft(form.dataset.noteId);
      setOffline(false);
    } else {
      // Covers both a true network failure and a transient server error --
      // either way, retrying via the same reconnect path is harmless.
      setOffline(true);
    }
  });

  document.addEventListener('htmx:sendError', function (evt) {
    if (!isSaveForm(evt.detail.elt)) return;
    setOffline(true);
  });

  // Cheap extra flush: a tab can close mid-debounce (typed, then closed
  // within the 1.5s window) before any htmx:beforeRequest fires.
  window.addEventListener('pagehide', function () {
    var form = getForm();
    if (form && form.dataset.noteId) writeDraft(form.dataset.noteId, formSnapshot(form));
  });

  // --- Resync on reconnect.
  window.addEventListener('online', function () {
    setOffline(false);
    var form = getForm();
    if (form && window.htmx) htmx.trigger(form, 'save');
  });

  window.addEventListener('offline', function () {
    setOffline(true);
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
    // other save does and waits for the 'online' listener above.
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
      recoverDraftForOpenNote();
    }
  });
})();
