# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project overview

A self-hosted, encrypted Markdown notebook app: Django backend, HTMX-driven server-rendered UI, Alpine.js for client-side state, Tailwind CSS v4 for styling. Note content is stored encrypted at rest using a per-user envelope encryption scheme (see Architecture below). This is early-stage — only `README.md` is committed so far; everything else in the tree is untracked.

## Commands

Package manager is `uv` (Python 3.12, see `.python-version` / `uv.lock`).

```bash
uv sync                        # install dependencies into .venv
uv run manage.py migrate       # apply migrations
uv run manage.py createsuperuser   # provision a user (self-registration is off by default)
uv run manage.py runserver     # dev server
```

Required `.env` (loaded via django-environ, `config/settings.py`) — see `.env.example` for the annotated full list. `NOTES_KEK` has **no default**: the app refuses to start without it, since it's the master key for note encryption. `DJANGO_SECRET_KEY` is likewise required whenever `DEBUG` is off (it keeps an insecure fallback only under `DEBUG=True`). `DEBUG` itself **defaults to `False`**, so an incomplete `.env` fails closed rather than serving debug pages. Other vars: `ALLOWED_HOSTS`, `CSRF_TRUSTED_ORIGINS`, `ACCOUNT_SIGNUP_ENABLED` (default `False`; flip on to expose the public `/accounts/register/` form), `ADMIN_URL` (where the admin mounts), `DATABASE_PATH`, `LOG_LEVEL`, and the `SECURE_*` HTTPS toggles.

Tests (stdlib `unittest`/Django test runner — no pytest, no test config in `pyproject.toml`):

```bash
uv run manage.py test                                  # full suite
uv run manage.py test notebooks                        # one app
uv run manage.py test encryption.tests.EncryptionRoundTripTests.test_wrong_kek_raises_invalid_token   # single test
```

Tailwind CSS: v4, CSS-first config (no `tailwind.config.js`, no npm/node_modules anywhere in the repo). Built with a vendored standalone Tailwind CLI binary at repo root (`./tailwindcss`, gitignored — download from the tailwindcss GitHub releases per the comment in `.gitignore`):

```bash
./tailwindcss -i theme/static_src/app.css -o static/css/app.css --watch   # while developing
./tailwindcss -i theme/static_src/app.css -o static/css/app.css --minify  # the build that gets committed
```

Source is `theme/static_src/app.css` (Tailwind `@theme` tokens, custom design system, hand-copied Pygments `codehilite` CSS for both light/dark — done by hand to avoid a Node dependency). Compiled `static/css/app.css` **is committed** (`--minify`), so deploys need neither Node nor the Tailwind binary — rebuild and commit it in the same change as any template edit that introduces new utility classes, or the deployed site renders without them. `theme/` is a static-source folder only, not a registered Django app.

No linter/formatter/type-checker is configured in this repo (no ruff/black/mypy config).

## Architecture

Three local Django apps under `INSTALLED_APPS` (`config/settings.py`): `accounts`, `encryption`, `notebooks`, plus project config in `config/`. Routing: `config/urls.py` mounts `accounts.urls` at `/accounts/` and `notebooks.urls` at `/` (root); `encryption` has no URLs — it's signal- and admin-only.

**accounts** — thin wrapper around Django's built-in auth (`LoginView`/`LogoutView`) plus a custom `register` view gated by `ACCOUNT_SIGNUP_ENABLED`. No models of its own; uses the stock `auth.User`.

**encryption** — envelope encryption for note content, the security-critical core:
- Every `User` gets a random per-user Data Encryption Key (DEK) the instant the row is created, via a `post_save` signal (`encryption/signals.py`) — covers self-registration, `createsuperuser`, and admin-created users uniformly.
- The DEK is stored only "wrapped" (Fernet-encrypted) in `UserEncryptionKey.wrapped_dek`, using a single master Key Encryption Key (`settings.NOTES_KEK`, deliberately distinct from `SECRET_KEY`). Note content is encrypted/decrypted with the user's own DEK, never directly with the KEK — see the module docstring in `encryption/crypto.py`.
- This is explicit-call encryption (`encrypt_note_content`/`decrypt_note_content`/`get_content()`/`set_content()`), not a transparent model field — per-user keys don't fit `Field.from_db_value`, which never receives the model instance.
- Key rotation: `uv run manage.py rotate_kek <new_kek>` unwraps every user's DEK with the *current* `NOTES_KEK` and re-wraps with the new one inside a single transaction, aborting entirely if any key fails to unwrap. **Must run before** updating `NOTES_KEK` in `.env` — the command needs the old key to unwrap; flipping the order first permanently bricks all keys.
- Admin (`encryption/admin.py`) makes `wrapped_dek` read-only with no add permission — hand-editing would make notes unrecoverable.

**notebooks** — the actual product: `Notebook` → `Note` (FK, cascade), function-based views, no DRF/CBVs. Key conventions in `notebooks/views.py`:
- Every view branches on `_is_htmx(request)` (checks the `HX-Request` header) to return either a full page (`workspace.html`) or an HTML fragment — the whole UI is a single-page HTMX app.
- Because one URL serves both shapes (and `hx-push-url` puts it in history), `HtmxCacheMiddleware` (`notebooks/middleware.py`) adds `Vary: HX-Request` to every response and `Cache-Control: no-store` to every authenticated one. Without it, Back/Forward and "reopen closed tab" restore the cached fragment from the HTTP cache — no `<head>`, unstyled plain text. Don't add per-view caching that overrides this.
- Multi-region updates use HTMX out-of-band swaps: helper functions concatenate several `render_to_string` fragments (main content + `oob_*.html` wrappers for the notebook rail / notes pane / editor pane) into one response so one request can update independent DOM regions at once. Some partials (e.g. `note_row.html`) take an `oob` context flag to serve both a normal list-item and an OOB single-row update from the same template.
- Ownership checks are always scoped by owner and return 404 (never 403) on mismatch, so existence of another user's data is never leaked — see `PerUserIsolationTests` in `notebooks/tests.py`.
- `note_preview` renders Markdown straight from POST body with no DB read/write, enabling per-keystroke live preview without touching stored ciphertext. `note_save` returns a minimal OOB fragment rather than re-rendering the whole list, since it fires on an autosave debounce (`hx-trigger="keyup changed delay:1500ms, focusout, save"` in `note_editor.html`, plus a `Ctrl+S`-triggered custom `save` event).
- Saves are version-checked: `Note.version` is bumped on every save, the editor posts back the version it loaded as `base_version` (hidden field), and `note_save` answers **409** (nothing written) if it doesn't match — a stale tab or leftover local draft can never overwrite newer content. A missing `base_version` is also a conflict. The client shows a "Load latest / Keep mine" bar (`note_editor.html`); `note_version` is a cheap JSON endpoint the editor polls on returning to the tab.
- Notebook/Note slugs are generated once at creation (`_unique_slug` in `notebooks/models.py`) and never regenerated on rename, so links stay stable.
- **Version history**: `note_save` calls `_snapshot` inside its transaction to copy the *pre-save* title + ciphertext into an immutable `NoteRevision` — at most one per `NOTE_REVISION_WINDOW_MINUTES` (default 10), skipping an empty body or a copy of the newest revision, pruned to `NOTE_REVISION_LIMIT` (default 50) per note. `force_snapshot=1` (sent by the conflict bar's "Keep mine") and `note_restore` bypass the window, since the state they replace may be another device's work. Restore is non-destructive (snapshot first, then write the old revision as a new version), so the version bump sends other open editors to the 409 bar. The History button saves unsaved edits before opening the history pane (`notebooksOpenHistory` in `offline-notes.js`).
- **Trash**: deleting a note or notebook only sets `deleted_at`. The default managers (`LiveNoteManager`/`LiveNotebookManager`) hide trashed rows — a note is also hidden while its notebook is trashed — so every existing lookup treats trashed items as 404 with no per-view filter. Use `all_objects` for trash views and anywhere trashed rows must count (e.g. `_unique_slug`, so a restore never collides). Trashing a notebook doesn't stamp its notes, so restoring it doesn't resurrect notes trashed on their own. Trash is emptied only by hand ("Delete forever" / "Empty trash"); delete responses carry an Undo toast via `_toast` (HX-Trigger `toast`, handled in `app-errors.js`).

**Markdown pipeline** (`notebooks/markdown.py`, single `render_markdown()` entry point used by both `note_preview` and the decrypted-content render in `note_detail`): `python-markdown` (`fenced_code, tables, sane_lists, nl2br, codehilite`) piped through `nh3` (Rust HTML sanitizer) with an explicit tag/attribute allowlist. Non-obvious gotcha (documented in the module and covered by a regression test): `nh3` strips `class` by default, but `codehilite` emits `class=` for Pygments CSS hooks — `class` must stay allowlisted on `span`/`code`/`div`/`pre` or syntax highlighting silently renders unstyled after sanitization.

**Frontend conventions**: `templates/base.html` is the only top-level template; per-app templates live under `<app>/templates/<app>/` (`APP_DIRS=True`). It sets `hx-headers` on `<body>` so every HTMX request auto-carries the CSRF token, and does inline dark-mode bootstrapping (`localStorage` / `prefers-color-scheme`) before paint to avoid FOUC. `notebooks/templates/notebooks/workspace.html` is the app shell; an Alpine component listens for `htmx:after-swap` to decide which of three panes (rail/notes/editor) is visible on mobile. Styling uses a custom Tailwind design-system vocabulary layered on top of raw utilities — neumorphic shadow classes (`shadow-flat`, `shadow-pressed`, `shadow-convex`), custom color tokens (`grey-1`..`grey-6`, `primary`, `secondary`, `secondary-shade-b`), and custom type-scale classes (`text-scale-0`, `text-scale-neg-1`, etc.) defined in `theme/static_src/app.css` — match these tokens rather than inventing ad hoc Tailwind values when adding UI.

**Error handling** (`static/js/app-errors.js`, `notebooks/middleware.py`): htmx never swaps 4xx/5xx, so failures are surfaced client-side from one Alpine store (`$store.app`) — a banner under the header for ongoing states (session expired → 401, stale CSRF → 403, offline → network error), toasts for one-off failures, and a delayed progress bar. `HtmxErrorMiddleware` turns `login_required`'s redirect into a 401 for htmx requests (XHR would otherwise follow it to a 200 login page and the editor would treat a failed save as saved) and renders an owner-scoped "no longer exists" fragment for `Http404`. A 4xx fragment the client should swap must carry `X-Swap-Error` (use `_swappable_error` in `views.py`); any other error response is never swapped. Mark requests that fire while typing with `data-background` on an ancestor so they never toast or show the progress bar. Editor save state, retry-with-backoff and localStorage drafts live in `offline-notes.js`; it never saves, drafts or retries unless the editor is `dirty` (a clean editor may be showing an old copy of the note), and on `visibilitychange`/`online`/bfcache `pageshow` it reloads a clean editor whose version is out of date. The editor form is `autocomplete="off"` so browsers can't restore stale typed values over fresh HTML on back/forward or reload. A note that fails to decrypt renders `note_undecryptable.html` instead of the editor, so autosave can never overwrite its ciphertext.

## Deployment

`DEPLOY.md` is the operator guide (Debian VPS, gunicorn behind nginx, SQLite);
sample configs live in `deploy/` (`gunicorn.conf.py`, `systemd/*.service|socket`,
`nginx/*.conf`). Two things there constrain how code is written:

- **SQLite runs in WAL mode** (`DATABASES['default']['OPTIONS']` in settings, with
  `transaction_mode='IMMEDIATE'` and a 20s `timeout`). The reasoning is in the
  comment at that setting — every request reads the DB-backed session, and the
  editor writes every 1.5s while preview reads every 400ms.
- **`templates/500.html` is deliberately standalone** — no `{% extends %}`, no
  template tags, inline styles. Django renders it with an empty context and no
  request, so anything depending on `base.html` or a context processor can fail
  exactly when it is most needed. `templates/404.html` has no such constraint and
  does extend `base.html`.
