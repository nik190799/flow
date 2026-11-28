// Strict JSON for signed payloads (SPEC.md section 2.1). Parsers disagree on which copy of a repeated
// key wins, so a payload that repeats a key in one object is refused before anything reads it.
import 'dart:convert';
import 'bytes.dart';
import 'errors.dart';

Map<String, Object?> parseStrict(List<int> bytes, [String what = 'payload']) {
  String text;
  try {
    text = utf8Strict(bytes);
  } on FormatException {
    refuse('malformed', '$what is not valid UTF-8');
  }
  Object? value;
  try {
    value = jsonDecode(text);
  } on FormatException catch (e) {
    refuse('malformed', '$what is not JSON: ${e.message}');
  }
  final dup = _findDuplicateKey(text);
  if (dup != null) refuse('malformed', '$what repeats the key ${jsonEncode(dup)} in one object');
  if (value is! Map<String, Object?>) refuse('malformed', '$what must be a JSON object');
  return value;
}

// Walks already-valid JSON text and returns the first key repeated within one object, or null.
String? _findDuplicateKey(String s) {
  final stack = <Set<String>?>[];
  var i = 0;
  var expectKey = false;
  while (i < s.length) {
    final c = s.codeUnitAt(i);
    if (c == 0x22) {
      var j = i + 1;
      while (s.codeUnitAt(j) != 0x22) {
        j += s.codeUnitAt(j) == 0x5c ? 2 : 1;
      }
      if (expectKey) {
        final key = jsonDecode(s.substring(i, j + 1)) as String;
        final keys = stack.last!;
        if (!keys.add(key)) return key;
        expectKey = false;
      }
      i = j + 1;
      continue;
    }
    if (c == 0x7b) {
      stack.add(<String>{});
      expectKey = true;
    } else if (c == 0x5b) {
      stack.add(null);
    } else if (c == 0x7d || c == 0x5d) {
      stack.removeLast();
    } else if (c == 0x2c) {
      expectKey = stack.last != null;
    }
    i++;
  }
  return null;
}

bool isObj(Object? v) => v is Map;
