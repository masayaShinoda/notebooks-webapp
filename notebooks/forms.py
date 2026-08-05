from django import forms

from .models import NOTEBOOK_COLORS, Notebook


class NotebookForm(forms.ModelForm):
    # `initial` so a radio is pre-checked on render -- otherwise a submit
    # without explicitly clicking a swatch sends no value at all for a
    # required field, and fails validation with no visible reason.
    color = forms.ChoiceField(choices=NOTEBOOK_COLORS, widget=forms.RadioSelect, initial='slate')

    class Meta:
        model = Notebook
        fields = ['title', 'color']


class NoteForm(forms.Form):
    """Not a ModelForm: `encrypted_content` should never be bound directly
    to a form field. `body` is plaintext in memory only, for the duration
    of the request -- views are responsible for calling Note.set_content().
    """

    title = forms.CharField(
        max_length=200, required=False,
        widget=forms.TextInput(attrs={
            'placeholder': 'Untitled note',
            'class': 'text-scale-2 font-semibold border-none shadow-none px-0 bg-transparent rounded-lg focus:outline-none focus:shadow-pressed focus:px-2 transition-shadow',
        }),
    )
    body = forms.CharField(
        required=False,
        widget=forms.Textarea(attrs={
            'placeholder': 'Start writing in Markdown…',
            'class': 'h-full resize-none border-none shadow-flat focus:outline-none focus:shadow-pressed transition-shadow',
        }),
    )
