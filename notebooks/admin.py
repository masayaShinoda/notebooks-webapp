from django.contrib import admin
from unfold.admin import ModelAdmin

from .models import Note, Notebook


@admin.register(Notebook)
class NotebookAdmin(ModelAdmin):
    list_display = ('title', 'owner', 'color', 'updated_at')
    list_filter = ('color',)
    search_fields = ('title', 'owner__username')


@admin.register(Note)
class NoteAdmin(ModelAdmin):
    # `encrypted_content` is shown read-only, as ciphertext, on purpose --
    # decrypting it here would defeat the point of encrypting it at all.
    # It's expected (and reassuring) that this field looks like garbage.
    list_display = ('title', 'notebook', 'updated_at')
    search_fields = ('title', 'notebook__title')
    readonly_fields = ('encrypted_content', 'created_at', 'updated_at')
