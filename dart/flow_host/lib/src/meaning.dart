// What each element of a view means (SPEC.md section 12), so every presenter (a screen, a voice, an
// AI agent) agrees on it without knowing the app.
import 'llp.dart';

const _role = {'col': 'group', 'row': 'group', 'card': 'group', 'heading': 'heading', 'label': 'text', 'big': 'text', 'input': 'textbox', 'button': 'button', 'toggle': 'switch'};

String textOf(UiNode? n) {
  if (n == null) return '';
  if (n['k'] == 'text') return (n['t'] as String?) ?? '';
  return [for (final c in (n['c'] as List?) ?? const []) textOf(c as UiNode)].join(' ');
}

Map<String, String> attrsOf(UiNode n) => ((n['a'] as Map?) ?? const {}).cast<String, String>();
List<UiNode> kidsOf(UiNode n) => [for (final c in (n['c'] as List?) ?? const []) c as UiNode];

/// The meaning of one element: its role and, by role, name, level, field, action or state.
class Meaning {
  final String role; // group, heading, text, textbox, button, switch
  final String name;
  final String layout; // for groups: col, row, card (an unknown kind is a col)
  final int level;
  final bool strong, on;
  final String field, action;
  final String? submit;
  final String kind;
  const Meaning(this.role, {this.name = '', this.layout = 'col', this.level = 1, this.strong = false, this.on = false, this.field = '', this.action = '', this.submit, this.kind = ''});
}

Meaning meaning(UiNode n) {
  final a = attrsOf(n), k = n['k'] as String? ?? '', role = _role[k] ?? 'group';
  switch (role) {
    case 'heading':
      final l = int.tryParse(a['level'] ?? '');
      return Meaning(role, name: textOf(n), level: l != null && l >= 1 && l <= 6 ? l : 1, kind: k);
    case 'text':
      return Meaning(role, name: textOf(n), strong: k == 'big', kind: k);
    case 'textbox':
      final s = a['submit'];
      return Meaning(role, name: a['placeholder'] ?? '', field: a['bind'] ?? '', submit: (s == null || s.isEmpty) ? null : s, kind: k);
    case 'button':
      return Meaning(role, name: textOf(n), action: a['id'] ?? '', kind: k);
    case 'switch':
      return Meaning(role, name: textOf(n), on: a['on'] == '1', action: a['id'] ?? '', kind: k);
    default:
      return Meaning('group', layout: _role.containsKey(k) ? k : 'col', kind: k);
  }
}

/// The actions on screen as tools for an AI agent: exactly what the person can do by hand.
List<({String slot, String action, String description, List<({String field, String hint})> fields})> asTools(String slot, UiNode tree) {
  final all = <Meaning>[];
  void walk(UiNode n) {
    if (n['k'] == 'text') return;
    final m = meaning(n);
    if (m.role == 'group') {
      for (final c in kidsOf(n)) {
        walk(c);
      }
    } else {
      all.add(m);
    }
  }

  walk(tree);
  final fields = all.where((m) => m.role == 'textbox');
  return [
    for (final m in all.where((m) => m.role == 'button' || m.role == 'switch'))
      (
        slot: slot,
        action: m.action,
        description: m.role == 'button' ? m.name : 'Turn "${m.name}" ${m.on ? 'off' : 'on'}',
        fields: [for (final f in fields.where((f) => f.submit == m.action)) (field: f.field, hint: f.name)],
      ),
  ];
}
