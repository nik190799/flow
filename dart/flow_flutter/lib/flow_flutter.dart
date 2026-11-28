/// Shows a FLOW app's views as Flutter widgets (SPEC.md section 12).
///
/// A view is patched, never rebuilt from nothing: every element that is still present after a render
/// keeps its place in the widget tree (keyed by its meaning: a field by the state key it is bound to,
/// a button by its action). So when the code behind a view is swapped while it runs, the field the
/// person is typing in keeps its text, focus, caret and selection. Text is shown from the host's live
/// value, which is ahead of stored state while a swap is in flight.
///
/// The look comes from the app: [FlowStyle.of] reads the surrounding Theme, so the same view looks like
/// whatever app it is shown in.
library;

import 'dart:async';
import 'dart:math' as math;
import 'package:flow_host/flow_host.dart';
import 'package:flutter/material.dart';

/// How views look. Everything defaults to the surrounding Theme.
class FlowStyle {
  final TextStyle heading, label, big, button;
  final Color card, cardEdge, accent, onAccent, quiet, glint;
  final double radius, gap;
  final EdgeInsets cardPadding;
  final Duration motion;
  final List<BoxShadow> shadow;
  const FlowStyle({
    required this.heading,
    required this.label,
    required this.big,
    required this.button,
    required this.card,
    required this.cardEdge,
    required this.accent,
    required this.onAccent,
    required this.quiet,
    required this.glint,
    this.radius = 20,
    this.gap = 10,
    this.cardPadding = const EdgeInsets.fromLTRB(18, 16, 18, 16),
    this.motion = const Duration(milliseconds: 420),
    this.shadow = const [],
  });

  factory FlowStyle.of(BuildContext context) {
    final t = Theme.of(context), cs = t.colorScheme, tt = t.textTheme;
    return FlowStyle(
      heading: (tt.titleMedium ?? const TextStyle()).copyWith(fontWeight: FontWeight.w600, color: cs.onSurface),
      label: (tt.bodyMedium ?? const TextStyle()).copyWith(color: cs.onSurfaceVariant, height: 1.35),
      big: (tt.headlineMedium ?? const TextStyle()).copyWith(color: cs.onSurface, fontWeight: FontWeight.w600),
      button: (tt.labelLarge ?? const TextStyle()).copyWith(fontWeight: FontWeight.w600),
      card: cs.surfaceContainerLow,
      cardEdge: cs.outlineVariant.withValues(alpha: 0.6),
      accent: cs.primary,
      onAccent: cs.onPrimary,
      quiet: cs.surfaceContainerHighest,
      glint: cs.primary,
    );
  }

  FlowStyle copyWith({TextStyle? heading, TextStyle? label, TextStyle? big, TextStyle? button, Color? card, Color? cardEdge, Color? accent, Color? onAccent, Color? quiet, Color? glint, double? radius, double? gap, EdgeInsets? cardPadding, Duration? motion, List<BoxShadow>? shadow}) =>
      FlowStyle(
        heading: heading ?? this.heading,
        label: label ?? this.label,
        big: big ?? this.big,
        button: button ?? this.button,
        card: card ?? this.card,
        cardEdge: cardEdge ?? this.cardEdge,
        accent: accent ?? this.accent,
        onAccent: onAccent ?? this.onAccent,
        quiet: quiet ?? this.quiet,
        glint: glint ?? this.glint,
        radius: radius ?? this.radius,
        gap: gap ?? this.gap,
        cardPadding: cardPadding ?? this.cardPadding,
        motion: motion ?? this.motion,
        shadow: shadow ?? this.shadow,
      );
}

/// The running app's slots, as widgets. Shows the slots [show] accepts (all by default), in the
/// order the release placed them.
class FlowView extends StatefulWidget {
  final FlowHost host;
  final bool Function(String slot)? show;
  final FlowStyle? style;

  /// Wraps each slot, e.g. to label who answers for it. Gets the slot name and its view.
  final Widget Function(BuildContext context, String slot, Widget view)? frame;

  const FlowView({super.key, required this.host, this.show, this.style, this.frame});

  @override
  State<FlowView> createState() => _FlowViewState();
}

class _FlowViewState extends State<FlowView> {
  StreamSubscription<List<SlotView>>? _sub;
  List<SlotView> _slots = const [];
  final Map<String, TextEditingController> _text = {};
  final Map<String, FocusNode> _focus = {};

  @override
  void initState() {
    super.initState();
    _listen();
  }

  @override
  void didUpdateWidget(FlowView old) {
    super.didUpdateWidget(old);
    if (old.host != widget.host) {
      _sub?.cancel();
      _listen();
    }
  }

  void _listen() {
    _slots = widget.host.tree;
    _sub = widget.host.renders.listen((s) {
      if (mounted) setState(() => _slots = s);
    });
  }

  @override
  void dispose() {
    _sub?.cancel();
    for (final c in _text.values) {
      c.dispose();
    }
    for (final f in _focus.values) {
      f.dispose();
    }
    super.dispose();
  }

  TextEditingController _controller(String slot, String field) => _text.putIfAbsent('$slot|$field', () {
        final c = TextEditingController(text: widget.host.bound(slot, field));
        c.addListener(() {
          if (c.text != widget.host.bound(slot, field)) widget.host.setBound(slot, field, c.text);
        });
        return c;
      });

  FocusNode _node(String slot, String field) => _focus.putIfAbsent('$slot|$field', () => FocusNode(debugLabel: '$slot|$field'));

  @override
  Widget build(BuildContext context) {
    final style = widget.style ?? FlowStyle.of(context);
    final shown = [for (final s in _slots) if (widget.show?.call(s.slot) ?? true) s];
    return AnimatedSize(
      duration: style.motion,
      curve: Curves.easeOutCubic,
      alignment: Alignment.topCenter,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          for (final s in shown)
            if (s.tree != null)
              _SlotFrame(
                key: ValueKey('slot:${s.slot}'),
                hash: widget.host.runningHash(s.slot) ?? '',
                style: style,
                child: _wrap(context, s.slot, _Node(state: this, slot: s.slot, node: s.tree!, style: style)),
              ),
        ],
      ),
    );
  }

  Widget _wrap(BuildContext context, String slot, Widget view) => widget.frame?.call(context, slot, view) ?? view;
}

/// One slot: slides in the first time it appears, and draws a brief glint along its edge each time
/// the code behind it is swapped, so a live change is felt without anything jumping.
class _SlotFrame extends StatefulWidget {
  final String hash;
  final FlowStyle style;
  final Widget child;
  const _SlotFrame({super.key, required this.hash, required this.style, required this.child});
  @override
  State<_SlotFrame> createState() => _SlotFrameState();
}

class _SlotFrameState extends State<_SlotFrame> with TickerProviderStateMixin {
  late final AnimationController _enter = AnimationController(vsync: this, duration: widget.style.motion)..forward();
  late final AnimationController _glint = AnimationController(vsync: this, duration: const Duration(milliseconds: 1100));

  @override
  void didUpdateWidget(_SlotFrame old) {
    super.didUpdateWidget(old);
    if (old.hash != widget.hash && old.hash.isNotEmpty) _glint.forward(from: 0);
  }

  @override
  void dispose() {
    _enter.dispose();
    _glint.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final e = CurvedAnimation(parent: _enter, curve: Curves.easeOutCubic);
    return Padding(
      padding: EdgeInsets.only(bottom: widget.style.gap + 4),
      child: FadeTransition(
        opacity: e,
        child: AnimatedBuilder(
          animation: e,
          builder: (context, child) => Transform.translate(offset: Offset(0, 14 * (1 - e.value)), child: child),
          child: AnimatedBuilder(
            animation: _glint,
            builder: (context, child) => CustomPaint(
              foregroundPainter: _GlintPainter(_glint.value, widget.style.glint, widget.style.radius),
              child: child,
            ),
            child: widget.child,
          ),
        ),
      ),
    );
  }
}

class _GlintPainter extends CustomPainter {
  final double t;
  final Color color;
  final double radius;
  _GlintPainter(this.t, this.color, this.radius);

  @override
  void paint(Canvas canvas, Size size) {
    if (t <= 0 || t >= 1) return;
    final r = RRect.fromRectAndRadius(Offset.zero & size, Radius.circular(radius));
    final fade = math.sin(t * math.pi);
    final sweep = SweepGradient(
      transform: GradientRotation(t * 2 * math.pi - math.pi / 2),
      colors: [color.withValues(alpha: 0), color.withValues(alpha: 0.85 * fade), color.withValues(alpha: 0)],
      stops: const [0.0, 0.08, 0.22],
    );
    final p = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.6
      ..shader = sweep.createShader(Offset.zero & size);
    canvas.drawRRect(r.deflate(0.8), p);
  }

  @override
  bool shouldRepaint(_GlintPainter old) => old.t != t || old.color != color;
}

/// One element and its children. Keys come from meaning, so a control survives a swap.
class _Node extends StatelessWidget {
  final _FlowViewState state;
  final String slot;
  final UiNode node;
  final FlowStyle style;
  final bool top;
  const _Node({super.key, required this.state, required this.slot, required this.node, required this.style, this.top = true});

  static String keyOf(UiNode n) {
    if (n['k'] == 'text') return '#text';
    final m = meaning(n);
    return switch (m.role) {
      'textbox' => 'textbox:${m.field}',
      'button' || 'switch' => '${m.role}:${m.action}',
      'group' => 'group:${m.layout}',
      _ => m.role,
    };
  }

  List<Widget> _kids(List<UiNode> kids) {
    final seen = <String, int>{};
    return [
      for (final c in kids)
        _Node(
          key: ValueKey(() {
            final k = keyOf(c);
            final n = seen[k] = (seen[k] ?? -1) + 1;
            return '$k#$n';
          }()),
          state: state,
          slot: slot,
          node: c,
          style: style,
          top: false,
        ),
    ];
  }

  @override
  Widget build(BuildContext context) {
    if (node['k'] == 'text') return Text((node['t'] as String?) ?? '', style: style.label);
    final m = meaning(node);
    final a = attrsOf(node);
    switch (m.role) {
      case 'heading':
        final scale = const {1: 1.18, 2: 1.06, 3: 1.0, 4: 0.94, 5: 0.9, 6: 0.86}[m.level]!;
        return Semantics(
          header: true,
          child: Text(m.name, style: style.heading.copyWith(fontSize: (style.heading.fontSize ?? 16) * scale)),
        );
      case 'text':
        return Text(m.name, style: m.strong ? style.big : style.label);
      case 'textbox':
        return _Field(state: state, slot: slot, m: m, style: style);
      case 'button':
        final primary = a['style'] == 'primary' || a['style'] == null && _isFirstButton();
        final onTap = () => state.widget.host.dispatch(slot, m.action);
        final shape = RoundedRectangleBorder(borderRadius: BorderRadius.circular(999));
        final pad = const EdgeInsets.symmetric(horizontal: 18, vertical: 12);
        return primary
            ? FilledButton(
                onPressed: onTap,
                style: FilledButton.styleFrom(backgroundColor: style.accent, foregroundColor: style.onAccent, shape: shape, padding: pad, textStyle: style.button),
                child: Text(m.name),
              )
            : OutlinedButton(
                onPressed: onTap,
                style: OutlinedButton.styleFrom(foregroundColor: style.accent, side: BorderSide(color: style.cardEdge), shape: shape, padding: pad, textStyle: style.button),
                child: Text(m.name),
              );
      case 'switch':
        return MergeSemantics(
          child: InkWell(
            borderRadius: BorderRadius.circular(12),
            onTap: () => state.widget.host.dispatch(slot, m.action),
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 4),
              child: Row(children: [
                Expanded(child: Text(m.name, style: style.label.copyWith(color: style.heading.color))),
                Switch.adaptive(value: m.on, activeTrackColor: style.accent, onChanged: (_) => state.widget.host.dispatch(slot, m.action)),
              ]),
            ),
          ),
        );
    }
    // groups (and any kind this presenter doesn't know: it still shows its contents)
    if (m.kind == 'progress') {
      final v = (double.tryParse(a['value'] ?? '') ?? 0).clamp(0, 100) / 100;
      return ClipRRect(
        borderRadius: BorderRadius.circular(99),
        child: TweenAnimationBuilder<double>(
          tween: Tween(end: v),
          duration: style.motion,
          curve: Curves.easeOutCubic,
          builder: (context, x, _) => LinearProgressIndicator(value: x, minHeight: 7, color: style.accent, backgroundColor: style.quiet),
        ),
      );
    }
    final kids = _kids(kidsOf(node));
    if (m.layout == 'row') {
      return Wrap(spacing: style.gap, runSpacing: style.gap, crossAxisAlignment: WrapCrossAlignment.center, children: kids);
    }
    final col = Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      mainAxisSize: MainAxisSize.min,
      children: [
        for (var i = 0; i < kids.length; i++) ...[if (i > 0) SizedBox(height: style.gap), kids[i]],
      ],
    );
    if (m.layout == 'card' || top) {
      return DecoratedBox(
        decoration: BoxDecoration(
          color: style.card,
          borderRadius: BorderRadius.circular(style.radius),
          border: Border.all(color: style.cardEdge, width: 0.8),
          boxShadow: style.shadow,
        ),
        child: Padding(padding: style.cardPadding, child: col),
      );
    }
    return col;
  }

  bool _isFirstButton() => false;
}

class _Field extends StatelessWidget {
  final _FlowViewState state;
  final String slot;
  final Meaning m;
  final FlowStyle style;
  const _Field({required this.state, required this.slot, required this.m, required this.style});

  @override
  Widget build(BuildContext context) {
    final c = state._controller(slot, m.field);
    final live = state.widget.host.bound(slot, m.field);
    if (c.text != live) {
      // Another writer (an agent, an undo) changed it: show it, keeping the caret at the end.
      c.value = TextEditingValue(text: live, selection: TextSelection.collapsed(offset: live.length));
    }
    final border = OutlineInputBorder(borderRadius: BorderRadius.circular(14), borderSide: BorderSide(color: style.cardEdge));
    return TextField(
      controller: c,
      focusNode: state._node(slot, m.field),
      style: style.label.copyWith(color: style.heading.color),
      textInputAction: m.submit != null ? TextInputAction.done : TextInputAction.newline,
      onSubmitted: m.submit == null ? null : (_) => state.widget.host.dispatch(slot, m.submit!),
      decoration: InputDecoration(
        hintText: m.name,
        isDense: true,
        filled: true,
        fillColor: style.quiet.withValues(alpha: 0.5),
        contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
        border: border,
        enabledBorder: border,
        focusedBorder: border.copyWith(borderSide: BorderSide(color: style.accent, width: 1.4)),
      ),
    );
  }
}
