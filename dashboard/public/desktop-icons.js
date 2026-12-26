// desktop-icons.js — per-app inline SVGs + the two Start-button glyphs.
// Design: desktop-environment-design.md §2/§3. Same convention as
// launcher-view.js ICONS: 24 px, currentColor, stroke style, no emoji,
// no hotlinked URLs, no icon font. The per-app glyph is the SAME shape
// in both themes (a terminal is a terminal); only the Start glyph and
// the taskbar styling change with the theme.
'use strict';

(function () {
  const svg = (inner, filled) => '<svg viewBox="0 0 24 24" width="24" height="24" fill="' + (filled ? 'currentColor' : 'none') + '" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + inner + '</svg>';

  // One glyph per catalog app id (desktop-catalog.json "icon" field).
  const APP_ICONS = {
    // Terminal: >_ prompt glyph.
    terminal: svg('<path d="M4 17l6-5-6-5"/><path d="M12 19h8"/>'),
    // Firefox: globe (the existing launcher style; the fox mark is a
    // trademarked shape — a globe reads as "browser" without it).
    firefox: svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.5 2.6 3.9 5.7 3.9 9s-1.4 6.4-3.9 9c-2.5-2.6-3.9-5.7-3.9-9s1.4-6.4 3.9-9z"/>'),
    // Files: folder glyph.
    files: svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/>'),
    // Text Editor: pencil on a document.
    editor: svg('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="M9 15l5-5"/><path d="M13 10l1.5 1.5"/>'),
    // Calculator: key grid.
    calculator: svg('<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8 7h8"/><path d="M8 12h.01M12 12h.01M16 12h.01M8 16h.01M12 16h.01M16 16h.01"/>'),
    // Image Viewer: picture / mountain glyph.
    'image-viewer': svg('<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M4 18l5-5 3 3 3-3 5 5"/>'),
    // PDF Viewer: document with a folded corner.
    pdf: svg('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="M8 14h8M8 17h5"/>'),
  };

  // Start-button glyphs, one per theme (design §2.1/§2.2).
  // Linux: 9-dot grid ("Show Applications", GNOME-style).
  // Windows 11: four-pane Windows logo (accent blue via currentColor).
  const START_ICONS = {
    linux: '<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="5" r="1.8"/><circle cx="12" cy="5" r="1.8"/><circle cx="19" cy="5" r="1.8"/><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/><circle cx="5" cy="19" r="1.8"/><circle cx="12" cy="19" r="1.8"/><circle cx="19" cy="19" r="1.8"/></svg>',
    win11: '<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" aria-hidden="true"><rect x="3" y="3" width="8.5" height="8.5" rx="1"/><rect x="12.5" y="3" width="8.5" height="8.5" rx="1"/><rect x="3" y="12.5" width="8.5" height="8.5" rx="1"/><rect x="12.5" y="12.5" width="8.5" height="8.5" rx="1"/></svg>',
  };

  // Fallback glyph (unknown app id): a plain window square. Never blank.
  const FALLBACK_ICON = svg('<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 9h16"/>');

  // Aliases: the catalog's "icon" field uses descriptive names for
  // three apps (folder/document/picture); the app-id keys above stay
  // the canonical set. Both resolve to the same glyph.
  APP_ICONS.folder = APP_ICONS.files;
  APP_ICONS.document = APP_ICONS.editor;
  APP_ICONS.picture = APP_ICONS['image-viewer'];

  // Generic per-kind glyphs for self-service installs (design §4.4):
  // a GUI app installed from the dashboard has no own icon in v1, so
  // the catalog entry uses one of these three.
  // app-browser: globe — a window app that browses the web.
  APP_ICONS['app-browser'] = APP_ICONS.firefox;
  // app-terminal: >_ prompt — a command-line tool.
  APP_ICONS['app-terminal'] = APP_ICONS.terminal;
  // app-generic: plain window — any other installed GUI app.
  APP_ICONS['app-generic'] = FALLBACK_ICON;

  window.PM = window.PM || {};
  window.PM.desktopIcons = {
    app: (id) => APP_ICONS[id] || FALLBACK_ICON,
    start: (theme) => START_ICONS[theme] || START_ICONS.linux,
  };
})();
