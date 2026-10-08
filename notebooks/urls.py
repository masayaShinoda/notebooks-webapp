from django.urls import path

from . import views

app_name = 'notebooks'

urlpatterns = [
    path('', views.workspace, name='workspace'),
    path('notebooks/new/', views.notebook_create, name='notebook_create'),
    path('notebooks/<int:notebook_id>/', views.notebook_detail, name='notebook_detail'),
    path('notebooks/<int:notebook_id>/edit/', views.notebook_update, name='notebook_update'),
    path('notebooks/<int:notebook_id>/delete/', views.notebook_delete, name='notebook_delete'),
    path('notebooks/<int:notebook_id>/notes/new/', views.note_create, name='note_create'),
    path('notebooks/<int:notebook_id>/notes/<int:note_id>/', views.note_detail, name='note_detail'),
    path('notebooks/<int:notebook_id>/notes/<int:note_id>/save/', views.note_save, name='note_save'),
    path('notebooks/<int:notebook_id>/notes/<int:note_id>/version/', views.note_version, name='note_version'),
    path('notebooks/<int:notebook_id>/notes/<int:note_id>/preview/', views.note_preview, name='note_preview'),
    path('notebooks/<int:notebook_id>/notes/<int:note_id>/delete/', views.note_delete, name='note_delete'),
]
