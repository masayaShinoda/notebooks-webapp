from django.contrib.auth.models import User
from django.test import TestCase
from django.urls import reverse

from .markdown import render_markdown
from .models import Note, Notebook


class SlugUniquenessTests(TestCase):
    def test_notebook_slug_unique_per_owner_not_global(self):
        # Regression test for the old app's exact bug: title/slug were
        # globally unique, which breaks the moment a second user exists.
        alice = User.objects.create_user(username='alice', password='pw')
        bob = User.objects.create_user(username='bob', password='pw')

        nb1 = Notebook.objects.create(owner=alice, title='Personal')
        nb2 = Notebook.objects.create(owner=bob, title='Personal')

        self.assertEqual(nb1.slug, 'personal')
        self.assertEqual(nb2.slug, 'personal')

    def test_notebook_slug_collision_within_owner_gets_suffixed(self):
        alice = User.objects.create_user(username='alice', password='pw')
        nb1 = Notebook.objects.create(owner=alice, title='Personal')
        nb2 = Notebook.objects.create(owner=alice, title='Personal')
        self.assertEqual(nb1.slug, 'personal')
        self.assertEqual(nb2.slug, 'personal-2')

    def test_note_slug_unique_per_notebook(self):
        alice = User.objects.create_user(username='alice', password='pw')
        nb = Notebook.objects.create(owner=alice, title='Notebook')
        note1 = Note.objects.create(notebook=nb, title='First note')
        note2 = Note.objects.create(notebook=nb, title='First note')
        self.assertEqual(note1.slug, 'first-note')
        self.assertEqual(note2.slug, 'first-note-2')

    def test_note_slug_scope_is_per_notebook_not_global(self):
        alice = User.objects.create_user(username='alice', password='pw')
        nb1 = Notebook.objects.create(owner=alice, title='NB1')
        nb2 = Notebook.objects.create(owner=alice, title='NB2')
        note1 = Note.objects.create(notebook=nb1, title='Same title')
        note2 = Note.objects.create(notebook=nb2, title='Same title')
        self.assertEqual(note1.slug, 'same-title')
        self.assertEqual(note2.slug, 'same-title')


class PerUserIsolationTests(TestCase):
    def setUp(self):
        self.alice = User.objects.create_user(username='alice', password='pw')
        self.bob = User.objects.create_user(username='bob', password='pw')
        self.notebook = Notebook.objects.create(owner=self.alice, title='Alice notebook')
        self.note = Note(notebook=self.notebook, title='Alice note')
        self.note.set_content('alice secret')
        self.note.save()

    def test_owner_can_access_their_own_notebook_and_note(self):
        self.client.login(username='alice', password='pw')
        resp = self.client.get(reverse('notebooks:notebook_detail', args=[self.notebook.id]))
        self.assertEqual(resp.status_code, 200)
        resp = self.client.get(reverse('notebooks:note_detail', args=[self.notebook.id, self.note.id]))
        self.assertEqual(resp.status_code, 200)

    def test_other_user_gets_404_not_403(self):
        self.client.login(username='bob', password='pw')
        urls = [
            reverse('notebooks:notebook_detail', args=[self.notebook.id]),
            reverse('notebooks:notebook_update', args=[self.notebook.id]),
            reverse('notebooks:note_detail', args=[self.notebook.id, self.note.id]),
        ]
        for url in urls:
            resp = self.client.get(url)
            self.assertEqual(resp.status_code, 404, url)

    def test_other_user_cannot_save_or_delete(self):
        self.client.login(username='bob', password='pw')
        resp = self.client.post(
            reverse('notebooks:note_save', args=[self.notebook.id, self.note.id]),
            {'title': 'hacked', 'body': 'hacked'},
        )
        self.assertEqual(resp.status_code, 404)
        self.note.refresh_from_db()
        self.assertEqual(self.note.title, 'Alice note')
        self.assertEqual(self.note.get_content(), 'alice secret')

        resp = self.client.post(reverse('notebooks:note_delete', args=[self.notebook.id, self.note.id]))
        self.assertEqual(resp.status_code, 404)
        self.assertTrue(Note.objects.filter(pk=self.note.pk).exists())

        resp = self.client.post(reverse('notebooks:notebook_delete', args=[self.notebook.id]))
        self.assertEqual(resp.status_code, 404)
        self.assertTrue(Notebook.objects.filter(pk=self.notebook.pk).exists())

    def test_unauthenticated_redirects_to_login(self):
        urls = [
            reverse('notebooks:workspace'),
            reverse('notebooks:notebook_detail', args=[self.notebook.id]),
            reverse('notebooks:note_detail', args=[self.notebook.id, self.note.id]),
        ]
        for url in urls:
            resp = self.client.get(url)
            self.assertEqual(resp.status_code, 302)
            self.assertIn(reverse('accounts:login'), resp.headers['Location'])


class NoteEncryptionViewTests(TestCase):
    def setUp(self):
        self.alice = User.objects.create_user(username='alice', password='pw')
        self.notebook = Notebook.objects.create(owner=self.alice, title='Notebook')
        self.client.login(username='alice', password='pw')

    def test_note_save_encrypts_content_not_plaintext_in_db(self):
        note = Note.objects.create(notebook=self.notebook, title='Untitled note')
        secret = 'this must never be stored in plaintext'
        self.client.post(
            reverse('notebooks:note_save', args=[self.notebook.id, note.id]),
            {'title': 'My note', 'body': secret},
        )
        note.refresh_from_db()
        self.assertNotIn(secret, note.encrypted_content)
        self.assertEqual(note.get_content(), secret)
        self.assertEqual(note.title, 'My note')

    def test_note_preview_never_touches_db(self):
        note = Note.objects.create(notebook=self.notebook, title='Untitled note')
        note.set_content('original')
        note.save()
        updated_at_before = note.updated_at
        count_before = Note.objects.count()

        resp = self.client.post(
            reverse('notebooks:note_preview', args=[self.notebook.id, note.id]),
            {'body': '# Some heading\n\nUnsaved text'},
        )
        self.assertEqual(resp.status_code, 200)
        self.assertIn(b'Some heading', resp.content)

        note.refresh_from_db()
        self.assertEqual(note.updated_at, updated_at_before)
        self.assertEqual(note.get_content(), 'original')
        self.assertEqual(Note.objects.count(), count_before)


class MarkdownRenderingTests(TestCase):
    def test_basic_prose_renders(self):
        html = render_markdown('# Title\n\nSome **bold** text.')
        self.assertIn('<h1>Title</h1>', html)
        self.assertIn('<strong>bold</strong>', html)

    def test_script_tag_is_stripped(self):
        html = render_markdown("<script>alert('xss')</script>Hello")
        self.assertNotIn('<script', html)
        self.assertIn('Hello', html)

    def test_javascript_href_is_stripped(self):
        html = render_markdown('[click me](javascript:alert(1))')
        self.assertNotIn('javascript:', html)

    def test_onerror_attribute_is_stripped(self):
        html = render_markdown('<img src=x onerror="alert(1)">')
        self.assertNotIn('onerror', html)

    def test_codehilite_class_survives_sanitization(self):
        # Regression test for the specific gotcha: nh3 strips `class` by
        # default, which would silently break all code-block styling.
        html = render_markdown('```python\nprint(1)\n```')
        self.assertIn('class=', html)
        self.assertIn('codehilite', html)

    def test_fenced_code_tables_lists_render(self):
        html = render_markdown('- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n')
        self.assertIn('<li>one</li>', html)
        self.assertIn('<table>', html)


class WorkspaceAccessibilityTests(TestCase):
    """Guards the accessibility markup added in the interactive-element pass:
    a labelled color radio group, a named "new notebook" control, a skip link.
    """

    def setUp(self):
        User.objects.create_user(username='alice', password='pw')
        self.client.login(username='alice', password='pw')

    def test_new_notebook_form_labels_the_color_radio_group(self):
        resp = self.client.get(reverse('notebooks:notebook_create'))
        self.assertEqual(resp.status_code, 200)
        body = resp.content.decode()
        self.assertIn('<fieldset', body)
        self.assertIn('<legend', body)
        # RadioSelect emits real radio inputs, not a <select>.
        self.assertIn('type="radio"', body)
        self.assertNotIn('<select', body)

    def test_add_notebook_control_has_accessible_name(self):
        resp = self.client.get(reverse('notebooks:workspace'))
        self.assertContains(resp, 'aria-label="New notebook"')

    def test_base_template_has_skip_link_and_main_landmark(self):
        resp = self.client.get(reverse('notebooks:workspace'))
        self.assertContains(resp, 'href="#main"')
        self.assertContains(resp, 'id="main"')

    def test_invalid_title_marks_the_field_and_names_the_error(self):
        resp = self.client.post(reverse('notebooks:notebook_create'), {'title': '', 'color': 'slate'})
        body = resp.content.decode()
        self.assertIn('aria-invalid="true"', body)
        self.assertIn('id="id_title_error"', body)
        self.assertIn('aria-describedby="id_title_error"', body)
