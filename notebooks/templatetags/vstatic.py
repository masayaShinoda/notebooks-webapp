"""Cache-busting variant of ``{% static %}``.

``runserver`` serves ``STATICFILES_DIRS`` through ``django.views.static.serve``,
which sends only ``Last-Modified`` -- no ``Cache-Control``, no ``ETag``. With no
freshness directive the browser falls back to heuristic caching and reuses the
file *without revalidating*, so a rebuilt ``static/css/app.css`` silently keeps
rendering with the previous build's rules until a hard refresh.

Appending the file's mtime as ``?v=`` gives each build its own URL, so a normal
reload picks up the new bytes.
"""

import os

from django import template
from django.conf import settings
from django.contrib.staticfiles import finders
from django.templatetags.static import static

register = template.Library()

# Only populated when DEBUG is off: in development every rebuild must be seen,
# in production the mtime never changes for the life of the process.
_cache = {}


def _version(path):
    """Return the int mtime of ``path``, or None when it can't be resolved."""
    try:
        absolute = finders.find(path)
    except Exception:
        return None
    if not absolute:
        return None
    if isinstance(absolute, (list, tuple)):
        absolute = absolute[0]
    try:
        return int(os.path.getmtime(absolute))
    except OSError:
        return None


@register.simple_tag
def vstatic(path):
    """``{% vstatic 'css/app.css' %}`` -> ``/static/css/app.css?v=1758391452``.

    Falls back to the plain static URL when the file isn't on disk -- the
    compiled stylesheet is a gitignored build artifact and may legitimately be
    missing before the first Tailwind run, which must not break rendering.
    """
    url = static(path)
    if settings.DEBUG:
        version = _version(path)
    else:
        if path not in _cache:
            _cache[path] = _version(path)
        version = _cache[path]
    if version is None:
        return url
    return f'{url}?v={version}'
